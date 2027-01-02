// The superword rule: `N` passes of a loop run side by side, each value of a pass in lanes of
// its own width.
//
// A loop's passes are independent where the one legality says so (legality.js). Then whatever a
// pass computes, N of them compute at once, a value's N lanes over as many vectors as its width
// takes (`parts`): sixteen passes hold a byte in one vector, a word in four, a double in eight.
// The code is made from what the loop leaves, its stores, back to what they need: a value is
// lifted where something asks for it, where the scalar statement stands, in the lanes asked for,
// and a conversion between widths is the lanes regrouped. What a store drops is never computed:
// a byte's sum is a byte's sum in byte lanes, whatever the scalar's word held above it.
//
// Two rules decide a lane narrower than the scalar's register. The low bits of a sum, a
// difference, a product, a mask or a shift up are those of its operands' low bits: such a value
// is computed in the lanes its reader keeps, or in wider ones where that regroups less
// (`lanesFor`). Any other operator reads the bits it drops: it is
// computed in the narrowest lanes that hold its operands whole, by the range the code gives them
// (`range`), and its result regrouped. The same rule takes a Number: a double that is an integer
// within 2^53, read for its word, is the wrapping integer arithmetic of its terms.
//
// N is chosen by cost: the narrowest strip within a tenth of the cheapest a pass
// (cost-model.js), so a loop few passes long keeps more of them in lanes.
//
// A statement the lanes cannot take, a store at a place of its own, a bin added to, a count of what a
// test took, runs pass by pass past them, and the strip ends in it (`tailOf`): what it reads that the
// lanes can compute they hand it, a cell a pass. Where every such statement stands under a test they
// hold, a loop over the bits of the test runs the passes it holds in alone.
//
// Exact, each lane the scalar's own bits: an operator with no lane form declines the loop.
import { cloneNode, nodeEqual, nodeKey, walkAst } from '../../ast.js'
import { byCounter, difference, index, termsKey } from '../address.js'
import { f32Const, scaled } from '../float32.js'
import { collectWrites, constNum, hasSideEffect, isI32Const, isLocalGet, laneAccess, readExit } from './addr-model.js'
import { pairedProducts } from './paired-products.js'
import { ASIDE, BITS, BRIEF, GROWS, PACK, REORDER, SHORT, UNZIP, bounds, farArm, hasLanes, isLighter, isLong, isWorthRun, idleCost, isWorthTail, saving, isProfitable, isZero, rare, runCost, stripCost } from './cost-model.js'
import { flatten } from './flat.js'
import { askingOf, partings } from './idle.js'
import { branches, hasLoop, nestOf, setsIn, strays } from './nest.js'
import { NEUTRAL, cellsOf, foldsOf, neutral } from './folds.js'
import { matchCanonSelect, matchMagnitude } from './idioms.js'
import { LOAD_OPS, PPC_CALL2, STORE_OPS } from './lane-tables.js'
import { rerolled } from './reroll.js'
import { refusedFor, vecState } from './state.js'
import { isArr, looped } from './node-utils.js'
import { READS, shut, simdBound, simdLoop, stripOpen } from './scaffold.js'
import { joined } from './twins.js'
import { ANY, BYTES, COMPARE, FLIP, I32_MAX, I32_MIN, SUM, asCells, bare, choiceOf, constValue, conversion, facts, fits, hulled, localsOf, settled, span, union } from './values.js'

// ---- Lanes ----

// (`round`: the nearest single of each Number)
const SHAPE = { i8: 'i8x16', i16: 'i16x8', i32: 'i32x4', i64: 'i64x2', f32: 'f32x4', f64: 'f64x2', round: 'f32x4' }
/** The register a lane's scalar lives in. */
const HELD = { i8: 'i32', i16: 'i32', i32: 'i32', i64: 'i64', f32: 'f32', f64: 'f64', round: 'f32' }
/** The integer lanes as wide as these: a mask over them. */
const MASK = { i8: 'i8', i16: 'i16', i32: 'i32', i64: 'i64', f32: 'i32', f64: 'i64', round: 'i32' }
const NARROWER = ['i8', 'i16', 'i32'], MASKS = [...NARROWER, 'i64']
// (the accumulators of a fold: past them the registers the lanes work in go to memory)
const ACCUMULATORS = 8
// The cycles another strip's accumulators take to open and to fold: what the passes it takes off the loop's end have to save.
const APART = 10
// One test a strip against one a pass, past what the model counts of either: gathers of singles and of words, 1.12 of the
// cost by it, ran 0.71 of the time (Apple M4).
const ONE_TEST = 0.88
// Where a strip that may not run whole goes (`stop`)
const STOP = '$stop'
const LOW = { i8: 0xff, i16: 0xffff }

const get = (name) => ['local.get', name]
/** A counter's advance over `lanes` passes of `step`, a constant or an invariant local. */
const laneStep = (step, lanes) => isI32Const(step) ? ['i32.const', Number(step[1]) * lanes]
  : lanes === 1 ? cloneNode(step) : ['i32.mul', cloneNode(step), ['i32.const', lanes]]
const i32 = (k) => ['i32.const', k]
// two values of a type the same, bit for bit (a zero's sign and a NaN's kind too)
const sameBits = (T, a, b) => T[0] === 'i' ? [`${T}.eq`, a, b] : [`i${T.slice(1)}.eq`, [`i${T.slice(1)}.reinterpret_${T}`, a], [`i${T.slice(1)}.reinterpret_${T}`, b]]
const zero = () => ['v128.const', 'i32x4', '0', '0', '0', '0']
const bytesFrom = (at) => Array.from({ length: 16 }, (_, b) => String(at(b)))
const shuffle = (a, b, at) => ['i8x16.shuffle', ...bytesFrom(at), a, b]
/** The low halves of two vectors, side by side. */
const lows = (a, b) => shuffle(a, b, k => k < 8 ? k : k + 8)
/** The high half of a vector in the low one. */
const high = (a) => shuffle(a, cloneNode(a), k => k < 8 ? k + 8 : k)
const holdsCall = (n) => isArr(n) && (n[0] === 'call' || n.some(holdsCall))
const HALF = /^i\d+x\d+\.extend_(low|high)_(i\d+x\d+)_s$/
const SPLAT = /^[if]\d+x\d+\.splat$/
/** A vector read any number of times for nothing. */
const plain = (v) => v[0] === 'local.get' || v[0] === 'v128.const' || (SPLAT.test(v[0]) && isArr(v[1]) && v[1][0].endsWith('.const'))

// (a division no pass can trap in, its divisor a constant past zero)
const QUOTIENT = /^i32\.(?:div|rem)_[su]$/, CONVERT = /\.(?:convert_i32_[su]|promote_f32)$/
/** The multiplier and the shift that divide by `d` a word up to `most`, `x * m >> s`, `s` from `low` up by less than a lane's `bits`: or null,
 *  where `m` or the product takes more than its bits. `past`: a word below zero among them, whose quotient is that and one.
 *  (Granlund and Montgomery, "Division by invariant integers using multiplication", PLDI 1994.) */
const inverse = (d, most, low, bits, product, past = false) => {
  for (let s = 0, q = 0, r = 1; s < low + bits && q < 2 ** bits; s++) {
    // (2^s = q * d + r)
    const up = past || r > 0, e = up ? d - r : 0, m = up ? q + 1 : q
    if (s >= low && (past ? most * e <= 2 ** s : most * e < 2 ** s) && m < 2 ** bits) return most * m < 2 ** product ? { m, s } : null
    q *= 2; r *= 2
    if (r >= d) { r -= d; q++ }
  }
  return null
}
const EXACT = new Set(['neg', 'abs', 'floor', 'ceil', 'trunc', 'nearest', 'min', 'max', 'copysign'])
const STEP = new Set(['f64.add', 'f64.sub', 'f64.mul', 'f64.div', 'f64.sqrt'])
// (a range this wide is a counter's, up to 2^31 passes, by a factor that leaves the word within a few)
const PAST = 2 ** 42
const FLOAT_OPS = new Set([...EXACT, 'add', 'sub', 'mul', 'div', 'sqrt'])

// ---- Where a pass reads and writes ----

/**
 * The places a pass of the flat loop `list` touches, each by how it moves with the pass:
 *   'along'   the next pass's element is the next one
 *   'back'    the one before
 *   'stride'  another constant distance
 *   'each'    any other: an address of its own for each pass
 * An index held in a local is its definition (`locals.defs`). Where the counter goes up, a wrapped
 * neighbour (`x > 0 ? x - 1 : w - 1`) is the plain one, `peel` the passes at the ends where it is
 * not, and an index computed as a Number (`y * w + x`) is its whole part and the counter's.
 * `{ lost }` where a statement stores at a place of each pass's own: those that do.
 */
function placesOf(list, locals, bl, nest) {
  const shared = nest?.shared ?? NONE
  const iv = bl.incVar, ivs = bl.ivs ?? [], up = bl.dir !== -1, { sets, defs, moves, still, alike, registers } = locals, peel = { left: false, right: [] }
  // `n` over the counters and what no pass of a strip changes alone, or null
  const expand = (n, depth = 0) => {
    if (!isArr(n)) return n
    if (n[0] === 'local.get') {
      if (moves(n[1]) || !sets.has(n[1]) || shared.has(n[1])) return n
      return defs.has(n[1]) && depth < 16 ? expand(defs.get(n[1]), depth + 1) : null
    }
    if (!registers([n[0]])) return null
    const out = []
    for (const c of n) { const v = expand(c, depth); if (v == null) return null; out.push(v) }
    return out
  }
  const counter = (n) => isLocalGet(n, iv)
  // The counter as an i32, an i64 or a Number of it, and its neighbour `iv ± 1` the same way
  const isCounter = (n) => counter(n) || (isArr(n) && (n[0] === 'i64.extend_i32_s' || n[0] === 'f64.convert_i32_s') && counter(n[1]))
  const beside = (n, by) => isArr(n) && ((n[0] === 'i64.extend_i32_s' || n[0] === 'f64.convert_i32_s') && beside(n[1], by)
    || /^(?:i32|i64|f64)\.(?:add|sub)$/.test(n[0]) && isCounter(n[1]) && isArr(n[2]) && n[2][0].endsWith('.const') && Number(n[2][1]) === (n[0].endsWith('add') ? by : -by))
  // The other side of a signed comparison of the counter, a word: the nearest where it is past one
  const against = (c, rel) => {
    const m = isArr(c) ? COMPARE.exec(c[0]) : null
    if (!m || m[2] !== rel || m[3] === '_u' || !isCounter(c[1])) return null
    const e = c[2], none = i32(I32_MIN)
    return m[1] === 'i32' ? e : m[1] === 'f64' ? ['select', ['i32.trunc_sat_f64_s', e], none, ['f64.eq', e, e]]
      : m[1] === 'i64' ? ['select', ['i32.wrap_i64', e], none, ['i64.ge_s', e, ['i64.const', I32_MIN]]] : null
  }
  // A choice that wraps the counter's neighbour at an end of the row, as the neighbour
  const wrapped = (n) => {
    const p = choiceOf(n)
    if (!p) return null
    const [a, b, c] = p, zero = (rel) => { const e = against(c, rel); return !!e && isArr(c[2]) && c[2][0].endsWith('.const') && Number(c[2][1]) === 0 }
    if (beside(a, -1) && alike(b) && zero('gt')
      || beside(b, -1) && alike(a) && (zero('eq') || (isArr(c) && c[0] === 'i32.eqz' && counter(c[1])))) {
      peel.left = true
      return ['i32.sub', get(iv), i32(1)]
    }
    const end = beside(a, 1) && alike(b) ? against(c, 'lt') : beside(b, 1) && alike(a) ? against(c, 'eq') : null
    if (!end || !still(end)) return null
    peel.left = true
    if (!peel.right.some(e => nodeEqual(e, end))) peel.right.push(end)
    return ['i32.add', get(iv), i32(1)]
  }
  const plainly = (n) => {
    if (!isArr(n)) return n
    const w = wrapped(n)
    if (w) { const t = n[0] === 'if' ? n[1][1] : typeof n[1][0] === 'string' ? n[1][0].slice(0, 3) : 'i32'; return t === 'f64' ? ['f64.convert_i32_s', w] : t === 'i64' ? ['i64.extend_i32_s', w] : w }
    return n.map(plainly)
  }
  // The Number `n` as a word of the counters, `i`, and what is added to it: whole constants, `k`, and the rest
  const parts = (n) => {
    const c = constValue(n)
    if (c != null && Number.isInteger(c) && Math.abs(c) <= I32_MAX) return { i: null, k: c, rest: [] }
    if (alike(n)) return { i: null, k: 0, rest: [n] }
    if (n[0] === 'f64.convert_i32_s') return { i: n[1], k: 0, rest: [] }
    if (n[0] !== 'f64.add' && n[0] !== 'f64.sub') return null
    const a = parts(n[1]), b = a && parts(n[2]), minus = n[0] === 'f64.sub'
    if (!b) return null
    return { i: b.i ? [minus ? 'i32.sub' : 'i32.add', a.i ?? i32(0), b.i] : a.i, k: minus ? a.k - b.k : a.k + b.k, rest: [...a.rest, ...b.rest.map(r => minus ? ['f64.neg', r] : r)] }
  }
  const WORDED = /^i64\.(add|sub|mul)$/
  // An address by a Number's index, `a[y * W + x]`, in words: an element stands at a whole number alone, which makes
  // whole what a counter is added to. Two such are whole each where the strips test it (`whole`).
  const inWords = (n, whole) => {
    if (!isArr(n)) return n
    if (n[0] === 'i32.wrap_i64') {
      const x = n[1], op = WORDED.exec(x[0])?.[1]
      if (op) return inWords(['i32.' + op, ['i32.wrap_i64', x[1]], ['i32.wrap_i64', x[2]]], whole)
      if (x[0].startsWith('i64.extend_i32')) return inWords(x[1], whole)
    }
    const c = conversion(n), w = c && parts(c.x)
    if (!w?.i || !Number.isInteger(w.k)) return n.map(x => inWords(x, whole))
    const i = w.k ? ['i32.add', inWords(w.i, whole), i32(w.k | 0)] : inWords(w.i, whole)
    if (!w.rest.length) return i
    if (w.rest.length > 1) whole.push(...w.rest)
    return ['i32.add', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', w.rest.reduce((a, b) => ['f64.add', a, b])]], i]
  }
  const LANE = '$lane'
  // The address as pass `iv + $lane` reads it
  const ofLane = (n) => {
    if (!isArr(n)) return n
    if (n[0] === 'local.get') {
      if (n[1] === iv) return ['i32.add', n, get(LANE)]
      const k = ivs.find(k => k.name === n[1])
      return k ? ['i32.add', n, ['i32.mul', get(LANE), k.step]] : n
    }
    return n.map(ofLane)
  }
  const none = new Set(), places = new Map()
  // An address of each pass's own, in the terms the pass sets once: those at one distance are one
  const once = (n) => !isArr(n) || (n[0] === 'local.get' ? moves(n[1]) || !sets.has(n[1]) || shared.has(n[1]) || sets.get(n[1]).length === 1 && laneAccess(list, n[1], null) === 'write' : registers([n[0]]) && n.every(once))
  // (an address staged in a local, as the sum it was set to)
  const sum = (n, depth = 0) => {
    if (!isArr(n)) return n
    const d = n[0] === 'local.get' && depth < 16 && !moves(n[1]) ? defs.get(n[1]) : null
    return d && /^i32\.(?:add|sub|shl|mul)$/.test(d[0]) ? sum(d, depth + 1) : n.map(c => sum(c, depth))
  }
  const own = (p) => {
    const full = sum(p.at), at = once(full) ? full : p.at, f = once(at) ? index(at) : null
    return { ...p, at, kind: 'each', c: 0, k: f ? f.k + p.off : 0, key: f ? termsKey(f) : null }
  }
  const placeOf = (n) => {
    const store = !!STORE_OPS[n[0]], lane = LOAD_OPS[n[0]] ?? STORE_OPS[n[0]]
    let i = 1, off = 0
    for (; typeof n[i] === 'string'; i++) { if (!n[i].startsWith('offset=')) return null; off = +n[i].slice(7) }
    let at = expand(n[i])
    if (!at) return store ? null : own({ node: n, store, lane, op: n[0], at: n[i], off })
    const whole = []
    if (up) at = inWords(plainly(at), whole)
    const f = byCounter(ofLane(at), LANE, none), b = BYTES[lane]
    const base = { node: n, store, lane, op: n[0], at, off, whole }
    if (!f || !f.c) return store ? null : alike(at) ? { ...base, kind: 'still', c: 0, k: 0, key: null } : own(base)
    return { ...base, kind: f.c === b ? 'along' : f.c === -b ? 'back' : 'stride', c: f.c, k: f.k + off, key: f.key }
  }
  const lost = new Set()
  // (`armed`: in an arm of the pass, which it may not take)
  const seek = (s, armed) => walkAst(s, { enter: n => {
    if (!armed && n[0] === 'if') { seek(n[n[1][0] === 'result' ? 2 : 1], false); for (const a of n) if (isArr(a) && (a[0] === 'then' || a[0] === 'else')) for (const x of a.slice(1)) seek(x, true); return false }
    if (!LOAD_OPS[n[0]] && !STORE_OPS[n[0]]) return
    const p = placeOf(n)
    if (!p) { lost.add(top); return false }
    p.armed = armed
    p.of = top
    p.path = path
    // (a local a loop of the pass sets is a value of its own at each: two reads by one name of it are of one place
    // where nothing between sets it)
    p.site = shared.size ? stamped(p.at) : p.at
    if (p.key != null && p.site !== p.at) p.key += ' ' + stamps(p.at)
    places.set(n, p)
  } })
  const stamp = new Map(), moving = new Set(), named = (name) => { const own = name + '@' + stamp.get(name); moving.add(own); return own }
  const stamped = (n) => { if (!isArr(n)) return n; if (n[0] === 'local.get') return stamp.has(n[1]) ? get(named(n[1])) : n; const out = n.map(stamped); return out.some((c, i) => c !== n[i]) ? out : n }
  const stamps = (n) => !isArr(n) ? '' : n[0] === 'local.get' ? stamp.has(n[1]) ? named(n[1]) : '' : n.map(stamps).join('')
  let top = null, path = [], clock = 0
  const through = (list) => {
    for (const s of list) {
      if (!isArr(s)) continue
      top = s
      const fork = nest?.forks.has(s)
      if (s[0] !== 'loop' && !fork) { seek(s, false); if (s[0] === 'local.set' && shared.has(s[1])) stamp.set(s[1], ++clock); continue }
      const about = path, turned = () => walkAst(s, { enter: n => { if (n[0] === 'local.set' && shared.has(n[1])) stamp.set(n[1], ++clock) } })
      if (fork) seek(s[1], false); else turned()
      for (const own of fork ? s.slice(2) : [s]) {
        path = [...about, own]
        through(own)
      }
      path = about
      turned()
    }
  }
  through(list)
  if (lost.size) return { lost }
  // What every pass reads in place the pass at zero may store (`b[i] = a[i] * b[0]`): it runs as written
  const atZero = (n) => !isArr(n) ? n : counter(n) ? i32(0) : n.map(atZero)
  for (const p of places.values()) if (p.kind === 'still') for (const q of places.values()) if (q.store) {
    const d = difference(index(p.at), index(atZero(q.at))), k = d.k + p.off - q.off
    if (d.terms.size || k <= -BYTES[p.lane] || k >= BYTES[q.lane]) continue
    if (bl.dir === -1) return null
    peel.left = true
  }
  return { ...locals, places, peel, moving }
}

// ---- A strip of N passes ----

/**
 * The strip of `N` passes of the flat loop `list`: `{ body, decls, init, land }`, its statements
 * but the counters' steps, the locals it takes, what runs ahead of the strips and past them. Null
 * where a value has no lanes. `flags`: a local set to one constant under a condition, read past
 * the loop alone, name → the constant. `singles`: the locals of the function that hold only Numbers a
 * single holds. `apart`: the address of a gather, and an element its pass tests the bounds of, are
 * computed pass by pass, not in lanes. `stop`: a strip one of whose passes reads past an array ends the
 * strips, and the loop runs on from there as written. `mirrored`: the lanes hold the passes last to first, as
 * elements read back to front load, which a fold in any order takes as they are. `skip`: the passes that run past the
 * lanes (`at.tail`) do nothing but where their conditions hold, and none runs where no lane's does; ASIDE: a strip where
 * they hold in most ends the strips for a while. `asks`: the flag of
 * a pass that only asks whether it acts (idle.js): a strip one of whose passes sets it ends the strips, `acting` what
 * makes `bits` of them, one a pass. `takes`: what the statements past the strip read of its passes, a local's name →
 * `[to, pass]` of each.
 */
function strip(N, list, at, F, bl, types, fresh, consts, singles, flags, serial, folding, inOrder, nest, spans, { apart, stop, mirrored, skip, asks, takes }) {
  const { sets, defs, moves, still, places, registers, tail = NONE } = at, iv = bl.incVar
  const { cell, guardOf, guarding, bind, typeOf, invariant, rangeOfCell, wide, range, truncated, under, whole53, truth } = F
  const find = (name, v = env) => F.find(name, v), exact = (e, v = env) => F.exact(e, v)
  const decls = [], init = [], land = [], top = ['__seq__'], late = ['__seq__'], truncs = new Map(), arms = [], asked = []
  let out = top, env = null, over = false
  const no = (why) => { if (vecState.whyNotActive && vecState.whyNotReason == null) vecState.whyNotReason = why; vecState.reasons?.push(['shape', why]); return null }
  const count = (L) => Math.max(1, N * BYTES[L] >> 4)
  const temp = (type, tag) => { const name = `$__${tag}${fresh.next++}`; decls.push(['local', name, type]); return name }
  const emit = (s) => { out.push(s) }
  // (a mask widened is held with what it widens: narrowed again it is that)
  const halves = new Map()
  const holdAt = (v) => {
    if (plain(v)) return v
    const half = HALF.exec(v[0])
    if (half) v = [v[0], holdAt(v[1])]
    const t = temp('v128', 'lv')
    if (half) halves.set(t, { high: half[1] === 'high', of: half[2], x: v[1] })
    emit(['local.set', t, v])
    return get(t)
  }
  const hold = (parts) => parts.map(holdAt)
  const all = (L, f) => Array.from({ length: count(L) }, (_, p) => f(p))
  const within = (list, v, f) => { const o = out, e = env; out = list; env = v; const r = f(); out = o; env = e; return r }

  // ---- regrouping ----
  /** The lanes of `parts` in lanes twice as wide, and again, up to `to`. */
  const widen = (parts, from, to, signed) => {
    while (from !== to) {
      const next = from === 'i8' ? 'i16' : from === 'i16' ? 'i32' : 'i64'
      const op = (half) => `${SHAPE[next]}.extend_${half}_${SHAPE[from]}_${signed ? 's' : 'u'}`
      if (count(next) > parts.length) parts = hold(parts).flatMap(v => [[op('low'), v], [op('high'), cloneNode(v)]])
      else parts = parts.map(v => [op('low'), v])
      from = next
    }
    return parts
  }
  /** The low bits of each lane in lanes of `to`: of a value in range `r`. */
  const narrow = (parts, from, to, r) => {
    const n = BYTES[from], m = BYTES[to]
    // (a byte above another, `x >>> 8` of two: the upper of each)
    const up = n === 2 && parts.every(v => v[0] === 'i16x8.shr_u' && isI32Const(v[2]) && constNum(v[2]) === 8)
    if (up) parts = parts.map(v => v[1])
    // two vectors at a time; lanes whose value the narrower hold go by the saturating form, any other
    // by its low bytes
    const pair = (a, b, n, m, sat) => {
      if (sat && n === 2 * m && n < 8) return [`${SHAPE[to === 'i8' && n === 4 ? 'i16' : m === 1 ? 'i8' : 'i16']}.narrow_${SHAPE[n === 4 ? 'i32' : 'i16']}_${sat}`, a, b ?? cloneNode(a = holdAt(a))]
      if (!b) { a = holdAt(a); b = cloneNode(a) }
      const per = 16 / n, lo = up ? 1 : 0
      return shuffle(a, b, k => { const L = Math.floor(k / m); return L < 2 * per ? (L < per ? 0 : 16) + (L % per) * n + k % m + lo : k % m })
    }
    const join = (list, f) => { const out = []; for (let i = 0; i < list.length; i += 2) out.push(f(list[i], list[i + 1] ?? null)); return out }
    const kind = up ? null : fits(r, 8 * m)
    if (kind && n === 4 && m === 1) {
      parts = join(parts, (a, b) => pair(a, b, 4, 2, 's'))
      return join(parts, (a, b) => pair(a, b, 2, 1, kind === 's' ? 's' : 'u'))
    }
    if (kind && n < 8) return join(parts, (a, b) => pair(a, b, n, m, kind === 's' ? 's' : 'u'))
    // (each step packs two vectors into one and halves their lanes, an unzip either machine has instructions for:
    // a word's bytes picked from two vectors at once are two table lookups, their tables made in the loop)
    for (let w = n; w > m; w /= 2) parts = join(parts, (a, b) => pair(a, b, w, w / 2, null))
    return parts
  }
  /** A mask's lanes, all ones or none, at another width. */
  const remask = (parts, from, to) => {
    if (BYTES[to] > BYTES[from]) return widen(parts, from, to, true)
    while (from !== to) {
      const next = from === 'i64' ? 'i32' : from === 'i32' ? 'i16' : 'i8', joined = []
      for (let i = 0; i < parts.length; i += 2) {
        const x = halves.get(parts[i][1]), y = parts[i + 1] ? halves.get(parts[i + 1][1]) : null
        if (x && !x.high && x.of === SHAPE[next] && (parts[i + 1] ? y?.high && y.of === x.of && nodeEqual(x.x, y.x) : true)) { joined.push(cloneNode(x.x)); continue }
        const a = parts[i + 1] ? parts[i] : holdAt(parts[i]), b = parts[i + 1] ?? cloneNode(a)
        joined.push(from === 'i64' ? shuffle(a, b, k => (k < 8 ? 0 : 16) + (k >> 2 & 1) * 8 + k % 4) : [`${SHAPE[next]}.narrow_${SHAPE[from]}_s`, a, b])
      }
      parts = joined; from = next
    }
    return parts
  }

  // ---- memory ----
  // An address a strip reads more than once, or at more than one distance, is computed once, at the
  // lowest of them.
  const groups = [], groupOf = new Map(), near = new Map(), back = (p) => p.c < 0 ? -p.c * (N - 1) : 0
  for (const p of places.values()) if (p.key != null) {
    const key = p.c + '|' + p.key, lo = p.k - back(p)
    let g = near.get(key)
    // (one a loop of the pass opens ends with that loop)
    if (!g || !g.path.every((l, i) => p.path[i] === l)) { g = { lo, p, name: '$at:' + groups.length, refs: [], each: null, slot: null, first: null, path: p.path }; groups.push(g); near.set(key, g) }
    if (lo < g.lo) { g.lo = lo; g.p = p }
    if (!p.armed) g.first ??= p.of
    groupOf.set(p, g)
  }
  // The operands of an access `by` bytes past the place `p` of the strip's first pass: `[address]`
  // or `[offset=, address]`
  const operands = (p, by = 0) => {
    const g = groupOf.get(p), ref = get(g.name), off = p.k + by - g.lo + g.p.off
    g.refs.push(ref)
    return off ? [`offset=${off}`, ref] : [ref]
  }
  const passAt = (n, L) => !L || !isArr(n) ? n : n[0] !== 'local.get' || !moves(n[1]) ? n.map(c => passAt(c, L))
    : ['i32.add', n, n[1] === iv ? i32(L) : laneStep((bl.ivs ?? []).find(k => k.name === n[1]).step, L)]
  const scalar = (p, L) => hulled(p.node, p.kind === 'each' ? [p.op, ...(p.off ? [`offset=${p.off}`] : []), cloneNode(passAt(p.at, L))] : [p.op, ...operands(p, p.c * L)])
  // By how much an address steps from a pass to the next, an invariant, or null (0 where it does not)
  const stepOf = (n) => {
    if (still(n)) return i32(0)
    if (n[0] === 'local.get') return n[1] === iv ? i32(1) : moves(n[1]) ? bl.ivs.find(k => k.name === n[1]).step : null
    const k = n[0] === 'i32.shl' || n[0] === 'i32.mul' ? still(n[2]) : n[0] === 'i32.add' || n[0] === 'i32.sub', a = k ? stepOf(n[1]) : null
    if (!a) return null
    if (n[0] === 'i32.shl' || n[0] === 'i32.mul') return [n[0], a, n[2]]
    const b = stepOf(n[2])
    return b && (isI32Const(b) && constNum(b) === 0 ? a : [n[0], a, b])
  }
  // The address each pass reads at a place of its own: `[offset, address]` of a pass, one step past
  // the pass before (`k += step`), or computed in lanes; null where it has none. Places a fixed
  // distance apart share one, laid ahead of the first statement that reads by it (`slot`): the last may
  // be asked for first.
  const laid = (at, m) => {
    const step = m ? null : stepOf(at)
    if (step) {
      const by = temp('i32', 'at')
      init.push(['local.set', by, cloneNode(step)])
      let past = null
      return Array.from({ length: N }, () => { const t = temp('i32', 'at'); emit(['local.set', t, past ? ['i32.add', get(past), get(by)] : cloneNode(at)]); return past = t })
    }
    if (apart && !m) {
      const own = passes(at)
      if (own) return own.map(a => { const t = temp('i32', 'at'); emit(['local.set', t, a]); return t })
    }
    let v = value(at, 'i32')
    if (!v) return null
    if (m) v = v.map((x, k) => ['v128.and', x, m[k]])
    v = hold(v)
    return Array.from({ length: N }, (_, L) => { const t = temp('i32', 'at'); emit(['local.set', t, ['i32x4.extract_lane', L % 4, cloneNode(v[L >> 2])]]); return t })
  }
  const addresses = (p) => {
    const under = guardOf(env), g = groupOf.get(p)
    // (in an arm every pass takes alike, ahead of any statement of its own that reads by the place: laid there)
    if (under || p.key == null || !g.slot) {
      // (under a condition a pass that does not take reads the first bytes of memory, whatever its address)
      const m = under && p.off <= 0xff00 ? inArm(under, 'i32') : null, names = under && !m ? null : laid(p.at, m)
      return names && ((L) => [p.off, get(names[L])])
    }
    const low = g.p
    g.each ??= within(g.slot, env, () => laid(low.at, null))
    return g.each && ((L) => [p.k - low.k + low.off, get(g.each[L])])
  }
  // Elements side by side from places of their own, each into its lane. A word, or a double a stride away, goes in from
  // a register of the lanes' own, whatever it holds: a load into the lane took twice the time (Apple M4). A double from
  // a place each pass computes is loaded into its lane: as fast there, and a sparse row 0.83 of the time on an EPYC 7763.
  const gathered = (p, T) => {
    const S = SHAPE[T], b = BYTES[T], per = Math.min(N, 16 / b), from = p.kind === 'each' ? addresses(p) : null
    if (p.kind === 'each' && !from) return places.has(p.node) && registers(p.at) && !guardOf(env) ? all(T, k => {
      let v = [`${S}.splat`, scalar(p, k * per)]
      for (let i = 1; i < per; i++) v = [`${S}.replace_lane`, i, v, scalar(p, k * per + i)]
      return v
    }) : null
    const into = b === 8 && p.kind === 'each'
    const at = (L) => { if (!from) return operands(p, p.c * L); const [off, a] = from(L); return off ? [`offset=${off}`, a] : [a] }
    return all(T, k => {
      let v = b >= 4 ? [`v128.load${8 * b}_zero`, ...at(k * per)] : [`${S}.splat`, [p.op, ...at(k * per)]]
      for (let i = 1; i < per; i++) {
        const o = at(k * per + i)
        v = b >= 4 && !into ? [`f${8 * b}x${16 / b}.replace_lane`, i, v, [`f${8 * b}.load`, ...o]] : [`v128.load${8 * b}_lane`, ...o.slice(0, -1), i, o[o.length - 1], v]
      }
      return v
    })
  }
  // N elements side by side from the lowest of them, as their own lanes
  const whole = (p, by) => {
    const size = N * BYTES[p.lane]
    if (size >= 16) return all(p.lane, k => ['v128.load', ...operands(p, by + 16 * k)])
    return [size === 2 ? ['i16x8.splat', ['i32.load16_u', ...operands(p, by)]] : [size === 8 ? 'v128.load64_zero' : 'v128.load32_zero', ...operands(p, by)]]
  }
  const reversed = (parts, L) => {
    const b = BYTES[L], n = Math.min(N, 16 / b)
    return parts.map(holdAt).reverse().map(v => shuffle(v, zero(), k => { const l = Math.floor(k / b); return l < n ? (n - 1 - l) * b + k % b : k }))
  }
  // Elements a small whole number of elements apart (`px[4 * i + 1]`): the bytes they stand among
  // loaded whole and their lanes picked. The last strip then reads as far as the pass after it does,
  // which is left to the loop (`over`). Undefined where the elements are no such run, or where a load
  // into each lane is less than the shuffles, no zip or unzip of two vectors.
  const picked = (p, T) => {
    const b = BYTES[T], m = p.c / b, g = groupOf.get(p), d = p.k - g.lo, j = d % p.c / b, size = N * p.c
    if (bl.dir === -1 || !(m === 2 || m === 3 || m === 4) || !Number.isInteger(j) || (size % 16 && size !== 8) || m === 3 && (b > 2 || N * b < 16) || m === 4 && b === 8) return undefined
    const far = [...places.values()].filter(q => groupOf.get(q) === g), last = Math.max(...far.map(q => q.k + BYTES[q.lane]))
    if (g.lo + d - j * b + p.c > last) { if (!far.some(q => !q.armed && q.k + BYTES[q.lane] === last)) return undefined; over = true }
    let v = size === 8 ? [['v128.load64_zero', ...operands(p, -j * b)]] : Array.from({ length: size / 16 }, (_, k) => ['v128.load', ...operands(p, 16 * k - j * b)])
    const per = 16 / b, from = (at) => (k) => at(Math.floor(k / b)) * b + k % b
    if (m === 3) return all(T, k => {
      const [x, y, z] = v.slice(3 * k, 3 * k + 3), at = (i) => 3 * i + j
      return shuffle(shuffle(x, y, from(i => i < per && at(i) < 2 * per ? at(i) : i % per)), z, from(i => at(i) < 2 * per ? i : at(i) - per))
    })
    // (the even or the odd of two vectors, by the bits of the element's place)
    for (let step = m, bit = j; step > 1; step >>= 1, bit >>= 1) {
      const half = []
      for (let k = 0; k < v.length; k += 2) { const x = v[k + 1] ? v[k] : holdAt(v[k]); half.push(shuffle(x, v[k + 1] ?? cloneNode(x), from(i => (2 * i + (bit & 1)) % (2 * per)))) }
      v = half
    }
    return v
  }
  const PAIR = { i8: 'v128.load8x8', i16: 'v128.load16x4', i32: 'v128.load32x2' }
  const load = (e, L) => {
    const p = places.get(e), T = p.lane
    if (HELD[T] !== HELD[L]) return no(`${e[0]}: no ${L} lane reads it`)
    const signed = e[0].endsWith('_s')
    if (p.kind === 'still') return splat([p.op, ...(p.off ? [`offset=${p.off}`] : []), p.at], L)
    if (p.kind === 'each' || p.kind === 'stride') {
      const v = (p.kind === 'stride' ? picked(p, T) : undefined) ?? gathered(p, T)
      return !v ? null : BYTES[L] > BYTES[T] ? widen(v, T, L, signed) : BYTES[L] < BYTES[T] ? narrow(v, T, L, null) : v
    }
    if (p.kind === 'back') {
      const parts = mirrored ? whole(p, -back(p)) : reversed(whole(p, -back(p)), T)
      return BYTES[L] > BYTES[T] ? widen(parts, T, L, signed) : BYTES[L] < BYTES[T] ? narrow(parts, T, L, null) : parts
    }
    if (BYTES[L] === BYTES[T]) return whole(p, 0)
    if (BYTES[L] < BYTES[T]) return narrow(whole(p, 0), T, L, null)
    // (the elements of half a vector, widened as they load)
    const next = T === 'i8' ? 'i16' : 'i32'
    if (N * BYTES[T] < 8) return widen(whole(p, 0), T, L, signed)
    return widen(all(next, k => [`${PAIR[T]}_${signed ? 's' : 'u'}`, ...operands(p, 8 * k)]), next, L, signed)
  }

  // ---- values ----
  const splat = (e, L) => {
    const T = typeOf(e) ?? HELD[L]
    let x = e
    if (T === 'f64' && L === 'f32') { const c = constValue(e); x = c != null ? f32Const(e[1]) ?? ['f32.const', c === c ? Math.fround(c) : 'nan'] : ['f32.demote_f64', e] }
    else if (T === 'f64' && L !== 'f64') { const c = constValue(e); x = c != null ? i32(c | 0) : ['i32.wrap_i64', ['i64.trunc_sat_f64_s', e]] }
    else if (T !== HELD[L]) return no(`${e[0]}: a ${T} in ${L} lanes`)
    return all(L, () => [`${SHAPE[L]}.splat`, cloneNode(x)])
  }
  // A counter as a value: the passes' own, in turn
  const ramps = new Map()
  const ramp = (name, L) => {
    if (HELD[L] !== 'i32') return no('a counter as a Number')
    const key = L + name
    let r = ramps.get(key)
    if (!r) {
      const S = SHAPE[L], per = 16 / BYTES[L], step = name === iv ? i32(1) : bl.ivs.find(k => k.name === name).step, by = isI32Const(step) ? constNum(step) : 1
      const pass = (l) => mirrored ? (N > l ? N - 1 - l : 0) : l
      const lanes = (k) => ['v128.const', S, ...Array.from({ length: per }, (_, i) => String(BYTES[L] < 4 ? pass(k * per + i) * by & LOW[L] : Math.imul(pass(k * per + i), by)))]
      if (!isI32Const(step) && L === 'i8') return no('a counter of a step no byte lane multiplies')
      r = within(top, null, () => hold(all(L, k => [`${S}.add`, [`${S}.splat`, get(name)], isI32Const(step) ? lanes(k) : [`${S}.mul`, [`${S}.splat`, cloneNode(step)], lanes(k)]])))
      ramps.set(key, r)
    }
    return r.map(cloneNode)
  }
  const lanesOf = (c, L) => {
    if (c.of) return lanesOf(c.of, L)
    let r = c.lanes.get(L)
    if (!r) {
      r = within(c.slot, c.env, () => { const v = c.serial ? packed(c, L) : c.cond ? chosen(c, L) : c.e ? made(c, L) : null; return v && hold(v) })
      if (!r) return null
      c.lanes.set(L, r)
    }
    return r.map(cloneNode)
  }
  // What a pass takes from the pass before runs pass by pass ahead of the strip (`serial`), its value
  // at each place the lanes read one kept
  const keptOf = ({ name, kept }, L) => { while (kept.length < N) kept.push(temp(types.get(name), 'at')); return get(kept[L]) }
  const packed = (c, L) => {
    if (c.serial.phi) return flowing(c.serial, L)
    const T = types.get(c.serial.name)
    return joins(T, L) ? sideBySide(T, L, k => keptOf(c.serial, k)) : no(`${c.serial.name}: a ${T} the loop carries in ${L} lanes`)
  }
  /** What a trip of a loop inside the pass finds in a local, in the lanes `L`. */
  const flowing = ({ name, range, phi: { T, of } }, L) => {
    const v = of.map(get)
    if (T === L) return v
    if (HELD[T] === 'i32' && HELD[L] === 'i32') return BYTES[T] > BYTES[L] ? narrow(v, T, L, range ?? null) : widen(v, T, L, range.lo < 0)
    if (T !== 'f64' || HELD[L] !== 'f32') return no(`${name}: a ${T} a loop carries in ${L} lanes`)
    const d = v.map(p => ['f32x4.demote_f64x2_zero', p]), out = []
    for (let i = 0; i < d.length; i += 2) out.push(d[i + 1] ? lows(d[i], d[i + 1]) : d[i])
    return out
  }
  // A Number a single holds, as that single
  const singled = (n) => {
    if (n[0] === 'f64.promote_f32') return n[1]
    if (n[0] === 'f64.const') return f32Const(n[1])
    if (n[0] !== 'select') return null
    const a = singled(n[1]), b = a && singled(n[2])
    return b && ['select', a, b, n[3]]
  }
  // Scalars of `T`, one of each pass, set side by side in lanes of `L`
  const joins = (T, L) => T === L || (T === 'i32' && HELD[L] === 'i32') || (T === 'f64' && (L === 'f32' || L === 'round'))
  const sideBySide = (T, L, of) => {
    let own = Array.from({ length: N }, (_, k) => of(mirrored ? N - 1 - k : k))
    if (T === 'f64' && HELD[L] === 'f32') { const s = own.map(singled); if (s.every(Boolean)) { T = 'f32'; own = s } }
    const S = SHAPE[T], per = 16 / BYTES[T]
    const v = hold(all(T, k => { let v = [`${S}.splat`, own[k * per]]; for (let i = 1; i < Math.min(N, per); i++) v = [`${S}.replace_lane`, i, v, own[k * per + i]]; return v }))
    if (HELD[L] !== 'f32' || T === 'f32') return T === L ? v : narrow(v, T, L, null)
    const d = v.map(p => ['f32x4.demote_f64x2_zero', p]), out = []
    for (let i = 0; i < d.length; i += 2) out.push(d[i + 1] ? lows(d[i], d[i + 1]) : d[i])
    return out
  }

  // ---- values pass by pass ----
  // A value as the loop as written computes it, once for each pass: what has no lane operator, and
  // (`apart`) the address of a gather and the test of its bounds, which lanes would only hand back.
  const passes = (e) => { const own = []; for (let k = 0; k < N; k++) { const v = ofPass(e, k); if (v == null) return null; own.push(v) } return own }
  const ofPass = (e, k) => {
    if (!isArr(e)) return e
    if (invariant(e)) return cloneNode(e)
    const op = e[0]
    if (op === 'local.get') {
      if (moves(e[1])) return passAt(e, k)
      const c = find(e[1])
      return c ? cellOf(c, k) : defs.has(e[1]) ? ofPass(defs.get(e[1]), k) : null
    }
    if (LOAD_OPS[op]) {
      // (an address of its own is a tree of its own: one read in it stands where `operands` will find it)
      const p = places.get(e), at = (p.kind === 'each' ? guardOf(env) : armed(env)) ? null : p.kind === 'each' ? ofPass(p.at, k) : cloneNode(p.at)
      return !at ? null : hulled(e, p.kind === 'each' || p.kind === 'still' ? [op, ...(p.off ? [`offset=${p.off}`] : []), at] : [op, ...operands(p, p.c * k)])
    }
    if (op === 'rows') return cloneNode(e[1 + k % (e.length - 1)])
    // (an address its test keeps in the array, past the test)
    const past = op === 'select' ? met.find(t => nodeEqual(t.c, e[3])) : null
    if (past) return ofPass(past.yes ? e[1] : e[2], k)
    if (!registers([op]) && !(QUOTIENT.test(op) && isI32Const(e[2]) && constNum(e[2]) > 0)) return null
    const own = [op]
    for (let i = 1; i < e.length; i++) { const v = ofPass(e[i], k); if (v == null) return null; own.push(v) }
    return outward(own)
  }
  const cellOf = (c, k) => {
    if (c.of) return cellOf(c.of, k)
    if (c.serial?.phi) { const { T, of } = c.serial.phi, per = 16 / BYTES[T]; return [`${SHAPE[T]}.extract_lane${BYTES[T] < 4 ? c.serial.range.lo < 0 ? '_s' : '_u' : ''}`, k % per, get(of[Math.floor(k / per)])] }
    if (c.serial) return keptOf(c.serial, k)
    if (c.guard) return null
    const t = c.passes[k] ??= within(c.slot, c.env, () => {
      const pick = c.cond ? [cellOf(c.a, k), cellOf(c.b, k), cellOf(c.cond, k)] : null, v = pick ? pick.every(Boolean) ? ['select', ...pick] : null : ofPass(c.e, k), T = v && typeIn(c)
      if (!T || plain(v)) return v
      const t = temp(T, 'at')
      emit(['local.set', t, v])
      return get(t)
    })
    return t && cloneNode(t)
  }
  const typeIn = (c) => c.cond ? typeIn(c.a) : c.of ? typeIn(c.of) : c.serial ? types.get(c.serial.name) : typeOf(c.e)
  // (each pass's own value where its operator has no lanes, side by side)
  const apiece = (e, L, why) => { const T = typeOf(e), own = joins(T, L) ? passes(e) : null; return own ? sideBySide(T, L, k => own[k]) : no(why) }
  // An element of a place of its own or, past the array, a constant: `{ x, c, yes }`, the element where `c` holds (`yes`) or fails
  const met = []
  const checked = (e) => {
    const p = choiceOf(e)
    const own = (x, y) => { while (isArr(x) && CONVERT.test(x[0])) x = x[1]; return places.get(x)?.kind === 'each' && isArr(y) && y[0].endsWith('.const') }
    return !p ? null : own(p[0], p[1]) ? { x: p[0], c: p[2], yes: true } : own(p[1], p[0]) ? { x: p[1], c: p[2], yes: false } : null
  }

  // (from the lanes the cell has, where the regrouping says as much)
  const made = (c, L) => {
    if (HELD[L] === 'i32') for (const T of ['i32', 'i16', 'i8']) {
      const has = T !== L ? c.lanes.get(T) : null
      if (!has) continue
      const r = rangeOfCell(c), kind = BYTES[T] < BYTES[L] ? fits(r, 8 * BYTES[T]) : null
      if (BYTES[T] > BYTES[L]) return narrow(has.map(cloneNode), T, L, r)
      if (kind) return widen(has.map(cloneNode), T, L, kind === 's')
    }
    return value(c.e, L)
  }
  const chosen = (c, L) => {
    const a = lanesOf(c.a, L), b = a && lanesOf(c.b, L)
    if (!b) return null
    const m = truthOf(c.cond, MASK[L])
    return m && blend(a, b, m)
  }
  const blend = (a, b, m) => a.map((x, k) => isZero(b[k]) ? ['v128.and', x, m[k]] : isZero(x) ? ['v128.andnot', b[k], m[k]] : ['v128.bitselect', x, b[k], m[k]])

  const value = (e, L) => {
    if (L === 'round') return rounded(e)
    if (invariant(e)) return splat(e, L)
    const op = e[0]
    if (op === 'local.get') {
      if (moves(e[1])) return ramp(e[1], L)
      const c = find(e[1])
      return c ? lanesOf(c, L) : defs.has(e[1]) ? value(defs.get(e[1]), L) : no(`${e[1]}: no lane data`)
    }
    if (LOAD_OPS[op]) return load(e, L)
    if (op === 'rows') return rowed(e.slice(1), L)
    if (HELD[L] === 'i32') { const w = conversion(e); if (w) return toWord(w, L) }
    if (op === 'select' || op === 'if') {
      const held = apart ? checked(e) : null
      if (stop && held && !guardOf(env)) {
        const m = test(bare(held.c), 'i32')
        if (!m) return null
        const some = m.reduce((x, y) => [held.yes ? 'v128.and' : 'v128.or', x, y])
        emit(['br_if', STOP, held.yes ? ['i32.eqz', ['i32x4.all_true', some]] : ['v128.any_true', some]])
        met.push(held)
        return value(held.x, L)
      }
      const T = typeOf(e), own = held && joins(T, L) ? passes(e) : null
      return own ? sideBySide(T, L, k => own[k]) : choose(e, L)
    }
    return L === 'f64' || L === 'f32' ? float(e, L) : L === 'i64' ? long(e, L) : typeOf(e) === 'f64' ? integer(e, L) : int(e, L)
  }
  /** A value of each copy's own (abreast.js), a register's or a constant's, copy by copy in every pass. */
  const rowed = (own, L) => {
    const T = typeOf(own[0]), of = (k) => own[k % own.length], k = own.map(constValue)
    if (!joins(T, L)) return no(`a ${T} of each copy's in ${L} lanes`)
    if (k.some(c => c == null) || L === 'round') return sideBySide(T, L, k => cloneNode(of(k)))
    const spelled = (x) => x !== x ? 'nan' : Object.is(x, -0) ? '-0' : Math.abs(x) === Infinity ? x < 0 ? '-inf' : 'inf' : String(x)
    const text = (l) => l >= N ? '0' : spelled(L === 'f32' ? Math.fround(k[l % k.length]) : BYTES[L] < 4 ? k[l % k.length] & LOW[L] : k[l % k.length])
    return all(L, p => ['v128.const', SHAPE[L], ...Array.from({ length: 16 / BYTES[L] }, (_, i) => text(p * 16 / BYTES[L] + i))])
  }
  const each = (L, op, args) => all(L, k => [op, ...args.map(a => a[k])])
  const values = (list, L) => { const out = []; for (const e of list) { const v = value(e, L); if (!v) return null; out.push(v) } return out }

  // A choice between two values: the arms run in every pass's lane, the condition's mask first. An
  // arm that calls runs only where some lane takes it.
  const choose = (e, L) => {
    const F = L === 'round' ? 'f32' : L, canon = HELD[L] !== 'i32' && L !== 'i64' && e[0] === 'select' ? matchCanonSelect(e, F) : null
    if (canon) {
      // (`x < 0 ? -x : x`: what the test holds for is a number)
      if (range(canon.val, env)?.nan === false) return value(canon.val, L)
      const x = value(canon.val, L), c = x && splat(canon.C, F), h = x && hold(x)
      return h && c && h.map((v, k) => ['v128.bitselect', c[k], v, [`${SHAPE[L]}.ne`, cloneNode(v), cloneNode(v)]])
    }
    const mag = HELD[L] === 'i32' ? matchMagnitude(e) : null
    if (mag) return magnitude(mag, L)
    const p = choiceOf(e)
    if (!p) return no(`${e[0]}: arms`)
    const c = bare(p[2]), ext = extreme(p[0], p[1], c, L)
    if (ext) return ext
    const m = truth(c, env) || L !== 'i64' || invariant(c) ? test(c, MASK[L]) : null
    if (!m) return null
    if (e[0] === 'if' && guards(c) && (touches(p[0]) || touches(p[1]))) {
      if (invariant(c)) return branched(p, c, L)
      if (!sweeps(p[0]) || !sweeps(p[1])) return no('an access its condition may guard')
    }
    const held = hold(m), first = ['__seq__'], cond = cell(c, env, first), up = guardOf(env)
    emit(first)
    cond.masks.set(MASK[L], held)
    const side = (x, yes) => { const own = ['__seq__'], r = within(own, guarding(under(env, c, yes), { cond, yes, up }), () => value(x, L)); return r && { own, r } }
    const a = side(p[0], true), b = a && side(p[1], false)
    if (!b) return null
    const calls = [a, b].map(s => holdsCall(s.own) || holdsCall(s.r))
    if (calls[0] === calls[1]) { emit(a.own); emit(b.own); return blend(a.r, b.r, held) }
    const [near, far] = calls[1] ? [a, b] : [b, a]
    emit(near.own)
    const names = near.r.map(v => { const t = temp('v128', 'lv'); emit(['local.set', t, v]); return t })
    const some = held.length === 1 ? cloneNode(held[0]) : held.map(cloneNode).reduce((x, y) => [calls[1] ? 'v128.and' : 'v128.or', x, y])
    const arm = ['then', far.own, ...names.map((t, k) => ['local.set', t, calls[1] ? ['v128.bitselect', get(t), far.r[k], cloneNode(held[k])] : ['v128.bitselect', far.r[k], get(t), cloneNode(held[k])]])]
    if (farArm(c) === (calls[1] ? 'else' : 'then')) rare.add(arm)
    emit(['if', calls[1] ? ['i32.eqz', ['i8x16.all_true', some]] : ['v128.any_true', some], arm])
    return names.map(get)
  }
  // A choice every pass makes alike: a branch over the lanes of either arm
  const branched = (p, c, L) => {
    const names = all(L, () => temp('v128', 'lv')), arms = [p[0], p[1]].map((x, i) => {
      const own = [i ? 'else' : 'then'], v = within(own, env, () => value(x, L))
      return v && [...own, ...v.map((q, k) => ['local.set', names[k], q])]
    })
    if (!arms[0] || !arms[1]) return null
    emit(['if', cloneNode(c), ...arms])
    return names.map(get)
  }
  /** `a < b ? a : b` and its like, the lesser or the greater of the two compared, or null. */
  const extreme = (x, y, c, L) => {
    const m = isArr(c) ? COMPARE.exec(c[0]) : null
    if (!m || m[2] === 'eq' || m[2] === 'ne') return null
    const straight = nodeEqual(c[1], x) && nodeEqual(c[2], y), crossed = nodeEqual(c[1], y) && nodeEqual(c[2], x)
    if (!straight && !crossed) return null
    const less = (m[2][0] === 'l') === straight
    if (m[1] === L && (L === 'f64' || L === 'f32')) {
      // (pmin(p, q) is `q < p ? q : p`, pmax `p < q ? q : p`: the chosen one strictly so, a NaN or a tie the other)
      if (m[2].length !== 2 || m[2][1] !== 't' || !straight) return null
      const v = values([y, x], L)
      return v && each(L, `${SHAPE[L]}.p${less ? 'min' : 'max'}`, v)
    }
    if (m[1] !== 'i32' || HELD[L] !== 'i32') return null
    const a = wide(x, range(x, env)), b = wide(y, range(y, env)), T = NARROWER.find(T => BYTES[T] >= BYTES[L] && common(a, b, T)), sign = signOf(m[3], a, b, T)
    const v = values([x, y], T)
    return v && regroup(each(T, `${SHAPE[T]}.${less ? 'min' : 'max'}${sign}`, v), T, L, union(a, b))
  }
  /** How lanes of `T` hold two words alike: 's', 'u', or null. A word's own lanes hold any. */
  const common = (a, b, T) => {
    if (T === 'i32') return 's'
    const p = fits(a, 8 * BYTES[T]), q = fits(b, 8 * BYTES[T])
    return !p || !q ? null : p !== 's' && q !== 's' ? 'u' : p !== 'u' && q !== 'u' ? 's' : null
  }
  // (the order of two words, in lanes of T: unsigned, sign-extended words are ordered as their low bits)
  const signOf = (sign, a, b, T) => T === 'i32' || sign === '_u' ? sign : '_' + common(a, b, T)
  /** A word's lanes as `to`: of a value in range `r`. */
  const regroup = (parts, from, to, r) => !parts || from === to ? parts : BYTES[from] > BYTES[to] ? narrow(parts, from, to, r) : widen(parts, from, to, r.lo < 0)
  const magnitude = (x, L) => {
    const r = wide(x, range(x, env)), T = NARROWER.find(T => BYTES[T] >= BYTES[L] && (T === 'i32' || fits(r, 8 * BYTES[T]) === 's' || fits(r, 8 * BYTES[T]) === 'b')), v = value(x, T)
    return v && regroup(v.map(p => [`${SHAPE[T]}.abs`, p]), T, L, r.lo > I32_MIN ? span(0, Math.max(-r.lo, r.hi)) : null)
  }

  // ---- doubles and singles ----
  // whether a Number is one a single holds, so its lanes may be singles'
  const single = (e, v = env) => {
    const op = e[0]
    if (op === 'f64.const') return f32Const(e[1]) != null
    if (op === 'f64.promote_f32') return true
    if (op === 'rows') return e.slice(1).every(x => single(x, v))
    if (op === 'f64.convert_i32_s' || op === 'f64.convert_i32_u') { const r = range(e[1], v); return !!r && r.lo >= -(2 ** 24) && r.hi <= 2 ** 24 && (r.lo >= 0 || op.endsWith('_s')) }
    if (op === 'local.get') { const x = find(e[1], v); return x ? singleCell(x) : singles().has(e[1]) }
    if (op.startsWith('f64.') && EXACT.has(op.slice(4))) return e.slice(1).every(x => single(x, v))
    const p = choiceOf(e)
    return !!p && single(p[0], v) && single(p[1], v)
  }
  const singleCell = (c) => c.single ??= c.serial ? singles().has(c.serial.name) : c.of ? singleCell(c.of) : c.cond ? singleCell(c.a) && singleCell(c.b) : single(c.e, c.env)
  // Whether a Number is never -0: a word's, a square, a sum with a side that never is.
  const plain0 = (e, v = env) => {
    const op = e[0], f = op.slice(4), r = op.startsWith('f') ? range(e, v) : null
    if (r && (r.lo > 0 || r.hi < 0) || f === 'abs' || f.startsWith('convert_')) return true
    if (f === 'const') return !Object.is(constValue(e), -0)
    if (op === 'local.get') { const x = find(e[1], v); return !!x && plain0Cell(x) }
    if (f === 'add' || f === 'max') return plain0(e[1], v) || plain0(e[2], v)
    if (f === 'sub' || f === 'sqrt' || f === 'promote_f32') return plain0(e[1], v)
    if (f === 'mul') return nodeEqual(e[1], e[2])
    const p = f === 'min' ? [e[1], e[2]] : choiceOf(e)
    return !!p && plain0(p[0], v) && plain0(p[1], v)
  }
  const plain0Cell = (c) => c.serial ? false : c.of ? plain0Cell(c.of) : c.cond ? plain0Cell(c.a) && plain0Cell(c.b) : plain0(c.e, c.env)
  // A Number read for its nearest single is computed in singles where that is one rounding step of
  // singles: a double's 53 bits are past the 2 * 24 + 2 with which the step rounded twice is the step
  // rounded once (Figueroa 1995; optimize/float32.js); a word over a power of two rounds as it converts.
  const rounds = (e, v = env) => {
    const op = e[0]
    if (invariant(e) || single(e, v) || op === 'f64.convert_i32_s' || op === 'f64.convert_i32_u') return true
    if (op === 'local.get') { const x = find(e[1], v); return !!x && roundsCell(x) }
    if (STEP.has(op)) return scaled(e) || e.slice(1).every(x => single(x, v))
    const p = choiceOf(e)
    return !!p && rounds(p[0], v) && rounds(p[1], v)
  }
  const roundsCell = (c) => c.rounds ??= c.serial ? true : c.of ? roundsCell(c.of) : c.cond ? roundsCell(c.a) && roundsCell(c.b) : rounds(c.e, c.env)
  const rounded = (e) => {
    if (invariant(e) || single(e)) return value(e, 'f32')
    if (e[0] === 'local.get') return lanesOf(find(e[1]), 'round')
    if (STEP.has(e[0])) { const v = values(e.slice(1), 'f32'); return v && each('f32', `f32x4.${e[0].slice(4)}`, v) }
    return choiceOf(e) ? choose(e, 'round') : converted(e, 'f32')
  }
  // A choice of words one of which every pass has alike (`x < 0 ? -1 : 1`) is one of their Numbers.
  const alike = (e, v = env) => {
    if (invariant(e)) return true
    if (e[0] === 'local.get') { const c = find(e[1], v); return !!c && alikeCell(c) }
    const p = conversion(e) ? null : choiceOf(e)
    return !!p && (alike(p[0], v) || alike(p[1], v))
  }
  const alikeCell = (c) => c.of ? alikeCell(c.of) : c.serial ? false : c.cond ? alikeCell(c.a) || alikeCell(c.b) : alike(c.e, c.env)
  const numberCell = (c, op, L) => {
    if (c.of) return numberCell(c.of, op, L)
    const key = `${op} ${L}`
    let r = c.lanes.get(key)
    if (!r) {
      r = within(c.slot, c.env, () => {
        const a = c.cond && numberCell(c.a, op, L), b = a && numberCell(c.b, op, L), m = b && truthOf(c.cond, MASK[L])
        const v = c.cond ? m && blend(a, b, m) : c.serial ? numbers(lanesOf(c, 'i32'), op, L) : value([op, c.e], L)
        return v && hold(v)
      })
      if (!r) return null
      c.lanes.set(key, r)
    }
    return r.map(cloneNode)
  }
  const converted = (e, L) => {
    if (!invariant(e[1]) && alike(e[1])) {
      if (e[1][0] === 'local.get') return numberCell(find(e[1][1]), e[0], L)
      const p = choiceOf(e[1]), type = e[0].slice(0, 3), number = (n) => isI32Const(n) ? [type + '.const', e[0].endsWith('_u') ? constNum(n) >>> 0 : constNum(n) | 0] : [e[0], n]
      return choose(['if', ['result', type], p[2], ['then', number(p[0])], ['else', number(p[1])]], L)
    }
    return numbers(value(e[1], 'i32'), e[0], L)
  }
  /** The words `v` as the Numbers the conversion `op` makes of them. */
  const numbers = (v, op, L) => {
    const unsigned = op.endsWith('_u')
    if (!v) return null
    if (L === 'f32') return v.map(p => [`f32x4.convert_i32x4_${unsigned ? 'u' : 's'}`, p])
    const halves = count('f64') > v.length ? hold(v).flatMap(p => [p, high(cloneNode(p))]) : v
    return halves.map(p => [`f64x2.convert_low_i32x4_${unsigned ? 'u' : 's'}`, p])
  }
  const float = (e, L) => {
    const op = e[0], f = op.slice(4)
    if (op === 'call') return called(e)
    if (f === 'convert_i32_s' || f === 'convert_i32_u') return converted(e, L)
    if (op === 'f64.promote_f32') {
      const v = value(e[1], 'f32')
      if (!v || L === 'f32') return v
      const halves = count('f64') > v.length ? hold(v).flatMap(p => [p, high(cloneNode(p))]) : v
      return halves.map(p => ['f64x2.promote_low_f32x4', p])
    }
    if (op === 'f32.demote_f64') {
      const x = e[1]
      if (rounds(x)) return rounded(x)
      const v = value(x, 'f64')
      if (!v) return null
      const d = v.map(p => ['f32x4.demote_f64x2_zero', p]), out = []
      for (let i = 0; i < d.length; i += 2) out.push(d[i + 1] ? lows(d[i], d[i + 1]) : d[i])
      return out
    }
    if (op === 'f64.reinterpret_i64') return value(e[1], 'i64')
    if (op === 'f32.reinterpret_i32') return value(e[1], 'i32')
    if (!FLOAT_OPS.has(f) || (op.startsWith('f64') && L === 'f32' && !EXACT.has(f))) return apiece(e, L, `${op}: no ${L} lane operator`)
    const v = values(e.slice(1), L), S = SHAPE[L]
    if (!v) return null
    if (f === 'copysign') {
      const sign = L === 'f64' ? ['i64x2.splat', ['i64.const', '0x8000000000000000']] : ['i32x4.splat', ['i32.const', '0x80000000']]
      return v[0].map((a, k) => ['v128.bitselect', v[1][k], a, cloneNode(sign)])
    }
    if (f === 'min' || f === 'max') return extremum(e, L, f, v)
    return each(L, `${S}.${f}`, v)
  }
  // Math.min and Math.max: against a literal that is no NaN and not the zero the pseudo form
  // misses, the pseudo form with the literal second is the same number (it keeps the other's NaN);
  // a maximum against +0 is the pseudo-maximum's magnitude: of a -0 it kept the -0.
  const extremum = (e, L, f, v) => {
    const S = SHAPE[L], lit = [e[1], e[2]].map(x => constValue(x) ?? (isLocalGet(x) && consts?.has(x[1]) ? consts.get(x[1]) : NaN))
    const keeps = (c) => c === c && !Object.is(c, f === 'min' ? -0 : 0), k = keeps(lit[1]) ? 1 : keeps(lit[0]) ? 0 : -1
    if (k >= 0) return each(L, `${S}.p${f}`, [v[1 - k], v[k]])
    const z = f === 'max' ? Object.is(lit[1], 0) ? 1 : Object.is(lit[0], 0) ? 0 : -1 : -1
    if (z >= 0) return each(L, `${S}.pmax`, [v[1 - z], v[z]]).map(p => [`${S}.abs`, p])
    return each(L, `${S}.${f}`, v)
  }
  const called = (e) => {
    const name = e[1]
    let args = e.slice(2)
    if (name === '$math.pow' && vecState.crPow) {
      const c = constValue(args[1]) ?? (isLocalGet(args[1]) ? consts?.get(args[1][1]) : null)
      if (c != null && Number.isFinite(c) && !Number.isInteger(c)) {
        const v = value(args[0], 'f64')
        return v && v.map(p => ['call', '$math.pow_fold_v', p, ['f64x2.splat', ['f64.const', c]]])
      }
    }
    args = values(args, 'f64')
    // (a kernel of the math runtime with no lanes of its own answers for one at a time)
    if (args && !PPC_CALL2[name]) {
      const own = args.map(hold), at = (k, i) => ['call', name, ...own.map(a => ['f64x2.extract_lane', i, cloneNode(a[k])])]
      return all('f64', k => ['f64x2.replace_lane', 1, ['f64x2.splat', at(k, 0)], at(k, 1)])
    }
    return args && all('f64', k => ['call', PPC_CALL2[name], ...args.map(a => a[k])])
  }

  // ---- words ----
  const long = (e, L) => {
    const op = e[0], f = op.slice(4)
    if (op === 'i64.reinterpret_f64') return value(e[1], 'f64')
    if (op === 'i64.extend_i32_s' || op === 'i64.extend_i32_u') { const v = value(e[1], 'i32'); return v && widen(v, 'i32', 'i64', op.endsWith('_s')) }
    if (f === 'shl' || f === 'shr_s' || f === 'shr_u') {
      if (!invariant(e[2])) return apiece(e, L, `${op}: a count each pass sets`)
      const v = value(e[1], L)
      return v && v.map(p => [`i64x2.${f}`, p, ['i32.wrap_i64', cloneNode(e[2])]])
    }
    const lane = { add: 'i64x2.add', sub: 'i64x2.sub', mul: 'i64x2.mul', and: 'v128.and', or: 'v128.or', xor: 'v128.xor' }[f]
    if (!lane) return apiece(e, L, `${op}: no lane operator`)
    const v = values(e.slice(1), L)
    return v && each(L, lane, v)
  }
  // A product in lanes of T of two factors at hand in lanes half as wide, by the multiply that widens;
  // undefined where they are not
  const doubled = (a, b, T) => {
    const S = T === 'i32' ? 'i16' : 'i8', signed = common(range(a, env), range(b, env), S)
    if (!signed || readAs(a) > BYTES[S] || readAs(b) > BYTES[S]) return undefined
    const v = values([a, b], S)
    if (!v) return null
    const op = (half) => `${SHAPE[T]}.extmul_${half}_${SHAPE[S]}_${signed}`
    if (count(T) === v[0].length) return each(S, op('low'), v)
    const h = v.map(hold)
    return h[0].flatMap((x, k) => ['low', 'high'].map(half => [op(half), cloneNode(x), cloneNode(h[1][k])]))
  }
  // What a value costs in lanes of `L`, and the lanes `T` it is made in: a sum, a product, a mask or a shift
  // up in those no narrower than `L` where its own vectors and the regroupings under it are least. The
  // samples of `(t * 5 & t >> 7) + …` are bytes and their shifts words, four vectors of them: made in bytes
  // each term is regrouped by itself, in halves the shifts are packed once and the sum once more.
  const lanesFor = (e, L) => {
    let at = priced.get(e)
    if (!at) priced.set(e, at = new Map())
    let r = at.get(L)
    if (!r) at.set(L, r = priceOf(e, L))
    return r
  }
  const priced = new Map(), under0 = (e, L) => lanesFor(e, L).cost
  const EXTEND = 1.25
  const regrouping = (from, to, r) => {
    if (BYTES[from] === BYTES[to]) return 0
    let cost = 0
    const step = BYTES[from] < BYTES[to] ? EXTEND : fits(r, 8 * BYTES[to]) ? PACK : UNZIP
    for (let k = NARROWER.indexOf(from), to0 = NARROWER.indexOf(to); k !== to0;) { k += k < to0 ? 1 : -1; cost += step * count(NARROWER[k]) }
    return cost
  }
  const wider = (L) => NARROWER.slice(NARROWER.indexOf(L))
  const priceOf = (e, L) => {
    const at = (cost, T = L) => ({ cost, T }), op = e[0], f = op.slice(4)
    if (invariant(e)) return at(0)
    if (op === 'local.get') {
      const c = moves(e[1]) ? null : find(e[1])
      return at(c ? cellPrice(c, L) : !moves(e[1]) && defs.has(e[1]) ? under0(defs.get(e[1]), L) : 0)
    }
    if (LOAD_OPS[op]) { const T = LOAD_OPS[op]; return at(HELD[T] === 'i32' ? regrouping(T, L, null) : 0) }
    const w = conversion(e)
    if (w) return at(exact(w.x) ? under0(w.x, L) : regrouping('i32', L, null))
    if (typeOf(e) === 'f64' && !SUM[f]) return at(f === 'neg' ? count(L) + under0(e[1], L) : e.length === 2 ? under0(e[1], L) : 0)
    if (truth(e, env)) return at(count(L))
    const bare0 = unmasked(e, L)
    if (bare0) return at(under0(bare0, L))
    const mask = f === 'and' || f === 'or' || f === 'xor'
    if (SUM[f] || mask || f === 'shl') {
      const r = range(e, env), of = f === 'shl' ? [e[1]] : [e[1], e[2]]
      let best = null
      for (const T of wider(L)) {
        if (f === 'mul' && T === 'i8' || f === 'shl' && T !== 'i32' && !(isI32Const(e[2]) && (constNum(e[2]) & 31) < 8 * BYTES[T])) continue
        const cost = count(T) * (f === 'mul' && T === 'i32' ? 1.5 : 1) + of.reduce((s, x) => s + under0(x, T), 0) + regrouping(T, L, r)
        if (!best || cost < best.cost) best = at(cost, T)
      }
      return best
    }
    if (f === 'shr_s' || f === 'shr_u') { const T = shiftedIn(e, L); return at(count(T) + under0(e[1], T) + regrouping(T, L, range(e, env)), T) }
    if (op === 'i32.extend8_s' || op === 'i32.extend16_s') { const T = f === 'extend8_s' ? 'i8' : 'i16'; return at(BYTES[L] <= BYTES[T] ? under0(e[1], L) : under0(e[1], T) + regrouping(T, L, null)) }
    const by = divided(e, L)
    if (by) return at((by.high ? 4 : 2) * count(by.T) + under0(e[1], by.T) + regrouping(by.T, L, range(e, env)), by.T)
    const p = choiceOf(e)
    return at(p ? count(L) + under0(p[0], L) + under0(p[1], L) : regrouping('i32', L, null))
  }
  // (a cell has one price, in the lanes that make it cheapest: a reader pays what its own lanes add)
  const cellPrice = (c, L) => {
    if (c.of) return cellPrice(c.of, L)
    if (c.serial) return regrouping(c.serial.phi && HELD[c.serial.phi.T] === 'i32' ? c.serial.phi.T : 'i32', L, c.serial.range ?? null)
    if (c.cond) return cellPrice(c.a, L) + cellPrice(c.b, L)
    const T = typeOf(c.e)
    if (T !== 'i32' && T !== 'f64') return 0
    return within(out, c.env, () => {
      const all = NARROWER.map(T => under0(c.e, T)), k = all.indexOf(Math.min(...all))
      return Math.min(under0(c.e, L) - all[k], regrouping(NARROWER[k], L, rangeOfCell(c)))
    })
  }
  /** The lanes a shift is made in: up, any whose bits the count leaves; down, those that hold the word whole, a sign
   *  shifted in where it is one. */
  const shiftedIn = (e, L) => {
    const k = isI32Const(e[2]) ? constNum(e[2]) & 31 : null, r = wide(e[1], range(e[1], env))
    return wider(L).find(T => T === 'i32' || (k != null && k < 8 * BYTES[T] && fits(r, 8 * BYTES[T]) && (e[0] === 'i32.shr_s' || r.lo >= 0)))
  }
  // The low bits of a sum, a difference or a product `e`, of its operands' (bytes have no product)
  const ring = (e, L, f = e[0].slice(4), a = e[1], b = e[2]) => {
    const { T } = lanesFor(e, L), wide = f === 'mul' ? doubled(a, b, T) : undefined
    if (wide !== undefined) return regroup(wide, T, L, null)
    const v = values([a, b], T)
    return v && regroup(each(T, `${SHAPE[T]}.${f}`, v), T, L, range(e, env))
  }
  /** What a mask of `e` leaves whole in lanes of `L`: every bit the lane has kept, or null. */
  const unmasked = (e, L) => {
    const k = !LOW[L] || e[0] !== 'i32.and' ? null : isI32Const(e[2]) ? [e[1], constNum(e[2])] : isI32Const(e[1]) ? [e[2], constNum(e[1])] : null
    return k && (k[1] & LOW[L]) === LOW[L] ? k[0] : null
  }
  // How lanes divide by the constant of `e`, or null: `T`, those it is made in, and the inverse; `high`: by the upper half of a product twice as wide
  const divided = (e, L) => {
    if (!QUOTIENT.test(e[0]) || !isI32Const(e[2]) || !(constNum(e[2]) > 1)) return null
    const d = constNum(e[2]), unsigned = e[0].endsWith('_u'), r = wide(e[1], range(e[1], env)), most = Math.max(-r.lo, r.hi)
    if (unsigned && r.lo < 0) return null
    const half = r.lo >= 0 && most < 2 ** 16 && BYTES[L] < 4 ? inverse(d, most, 16, 16, 32) : null
    if (half) return { ...half, T: 'i16', high: true }
    const word = r.lo >= 0 ? inverse(d, most, 0, 32, 32) : null
    if (word) return { ...word, T: 'i32', high: false }
    const long = inverse(d, most, 32, 32, 64, r.lo < 0)
    return long && { ...long, T: 'i32', high: true, below: r.lo < 0 }
  }
  const quotient = (e, L, { T, m, s, high: upper, below }) => {
    const x = value(e[1], T), v = x && hold(x), S = SHAPE[T], by = [`${S}.splat`, i32(m | 0)]
    if (!v) return null
    const W = T === 'i16' ? 'i32' : 'i64', b = BYTES[T], sign = T === 'i16' ? 'u' : 's'
    let q = v.map(p => {
      if (!upper) return [`${S}.mul`, cloneNode(p), by]
      const of = (half) => [`${SHAPE[W]}.extmul_${half}_${S}_${sign}`, cloneNode(p), cloneNode(by)]
      const lo = N * b > 8 ? of('low') : holdAt(of('low'))
      return shuffle(lo, N * b > 8 ? of('high') : cloneNode(lo), k => { const l = Math.floor(k / b); return (2 * (l % (8 / b)) + 1) * b + k % b + (l < 8 / b ? 0 : 16) })
    })
    if (upper && T === 'i32' && m >= 2 ** 31) q = q.map((p, k) => [`${S}.add`, p, cloneNode(v[k])])
    const left = upper ? s - 8 * b : s
    if (left) q = q.map(p => [`${S}.shr_${below ? 's' : 'u'}`, p, i32(left)])
    if (below) q = q.map((p, k) => [`${S}.sub`, p, [`${S}.shr_s`, cloneNode(v[k]), i32(31)]])
    if (e[0].startsWith('i32.rem')) q = q.map((p, k) => [`${S}.sub`, cloneNode(v[k]), [`${S}.mul`, p, [`${S}.splat`, cloneNode(e[2])]]])
    return regroup(q, T, L, range(e, env))
  }
  const int = (e, L) => {
    const op = e[0], f = op.slice(4), S = SHAPE[L]
    if (truth(e, env)) { const m = test(e, MASK[L]); return m && m.map(p => ['v128.and', p, [`${S}.splat`, i32(1)]]) }
    if (SUM[f]) return ring(e, L)
    if (f === 'and' || f === 'or' || f === 'xor') {
      const x = unmasked(e, L)
      if (x) return value(x, L)
      const { T } = lanesFor(e, L), v = values([e[1], e[2]], T)
      return v && regroup(each(T, 'v128.' + f, v), T, L, range(e, env))
    }
    if (f === 'shl' || f === 'shr_s' || f === 'shr_u') {
      if (!invariant(e[2])) return apiece(e, L, `${op}: a count each pass sets`)
      const T = lanesFor(e, L).T, v = value(e[1], T)
      const down = T === 'i32' || f === 'shl' ? f : wide(e[1], range(e[1], env)).lo >= 0 ? 'shr_u' : 'shr_s'
      return v && regroup(v.map(p => [`${SHAPE[T]}.${down}`, p, cloneNode(e[2])]), T, L, range(e, env))
    }
    if (op === 'i32.extend8_s' || op === 'i32.extend16_s') {
      const T = f === 'extend8_s' ? 'i8' : 'i16'
      return BYTES[L] <= BYTES[T] ? value(e[1], L) : regroup(value(e[1], T), T, L, { lo: -1 })
    }
    if (op === 'i32.wrap_i64') {
      const x = e[1]
      if (x[0] === 'i64.extend_i32_s' || x[0] === 'i64.extend_i32_u') return value(x[1], L)
      const v = value(x, 'i64'), w = v && narrow(v, 'i64', 'i32', null)
      return w && regroup(w, 'i32', L, null)
    }
    if (op === 'i32.reinterpret_f32') return regroup(value(e[1], 'f32'), 'i32', L, null)
    const by = divided(e, L)
    if (by) return quotient(e, L, by)
    return apiece(e, L, `${op}: no ${L} lane operator`)
  }
  // The word of a Number that is an integer: the wrapping arithmetic of its terms' words
  const integer = (e, L) => {
    const f = e[0].slice(4)
    if (f === 'convert_i32_s' || f === 'convert_i32_u' || f === 'floor' || f === 'ceil' || f === 'trunc' || f === 'nearest') return value(e[1], L)
    if (SUM[f]) return ring(e, L)
    if (f === 'neg') { const v = value(e[1], L); return v && v.map(p => [`${SHAPE[L]}.neg`, p]) }
    return no(`${e[0]}: no word of it`)
  }
  const toWord = ({ x, how }, L) => {
    const r = range(x, env), saturates = how === 'sat' || how === 'usat'
    if (exact(x) && (!saturates || (r.lo >= (how === 'usat' ? 0 : I32_MIN) && r.hi <= (how === 'usat' ? 0xffffffff : I32_MAX)))) return value(x, L)
    const unsigned = how[0] === 'u', S = single(x) ? 'f32' : 'f64', v = value(x, S)
    if (!v) return null
    const sure = saturates || (unsigned ? r && r.lo > -1 && r.hi < 2 ** 32 : !!truncated(r))
    const past = !sure && S === 'f64' && !unsigned && r && r.lo > -(2 ** 63) && r.hi < 2 ** 63 && Math.max(-r.lo, r.hi) >= PAST
    const words = sure ? inWords(v.map(p => truncate(p, S, unsigned, true)), S) : past ? inWords(v.map(p => reduced(p, r)), S) : guarded(v, S, how)
    return regroup(words, 'i32', L, truncated(r))
  }
  const truncate = (v, S, unsigned, exactly) => [`i32x4.${exactly || !vecState.relaxedSimd ? 'trunc_sat' : 'relaxed_trunc'}_${SHAPE[S]}_${unsigned ? 'u' : 's'}${S === 'f64' ? '_zero' : ''}`, v]
  // The words of a vector of doubles are the low half of one of words.
  const inWords = (words, S) => {
    if (S === 'f32') return words
    const out = []
    for (let i = 0; i < words.length; i += 2) out.push(words[i + 1] ? lows(words[i], words[i + 1]) : words[i])
    return out
  }
  // A truncation of a Number the passes take past the word (`(i * 2654435761) & 31`, a hash of the
  // counter) is its remainder by 2^32, each step of it exact.
  const reduced = (v, r) => {
    const t = holdAt(r.int ? v : ['f64x2.trunc', v]), k = (x) => ['f64x2.splat', ['f64.const', x]]
    return truncate(['f64x2.sub', t, ['f64x2.mul', ['f64x2.floor', ['f64x2.mul', cloneNode(t), k(2 ** -32)]], k(2 ** 32)]], 'f64', true, r.nan)
  }
  // Any other truncation answers past the word, or for a NaN, with the word's own end or with zero, the
  // relaxed one too: a lane at an end takes the scalar's conversion, every lane of its vector with it.
  // The tests of neighbouring truncations run as one (`batched`).
  const guarded = (v, S, how) => {
    const V = SHAPE[S], unsigned = how[0] === 'u', per = 16 / BYTES[S]
    const from = v.map(p => { const t = temp('v128', 'lv'); emit(['local.set', t, p]); return t })
    const one = (k) => {
      let x = [`${V}.extract_lane`, k % per, get(from[Math.floor(k / per)])]
      if (S === 'f32') x = ['f64.promote_f32', x]
      if (how === 'call') return ['call', '$__to_int32', x]
      const w = ['i32.wrap_i64', [unsigned ? 'i64.trunc_sat_f64_u' : 'i64.trunc_sat_f64_s', x]]
      return how === 'select' ? ['select', i32(0), w, ['f64.eq', cloneNode(x), ['f64.const', 'inf']]] : w
    }
    return inWords(from.map(t => truncate(get(t), S, unsigned, false)), S).map((fast, p) => {
      const to = temp('v128', 'lv'), s = ['local.set', to, null]
      let slow = ['i32x4.splat', one(4 * p)]
      for (let i = 1; i < Math.min(N, 4); i++) slow = ['i32x4.replace_lane', i, slow, one(4 * p + i)]
      const ends = unsigned ? ['i32x4.eq', get(to), ['i32x4.splat', i32(-1)]] : ['i32x4.lt_s', ['i32x4.add', get(to), ['i32x4.splat', i32(1)]], ['i32x4.splat', i32(I32_MIN + 2)]]
      truncs.set(s, { to, fast, ends, slow })
      emit(s)
      return get(to)
    })
  }

  // ---- truths ----
  const truthOf = (c, W) => {
    let m = c.masks.get(W)
    if (!m) {
      // (another width's mask regrouped, the nearest: the one its comparisons give, where that is the wider)
      const of = (k) => Math.abs(MASKS.indexOf(k) - MASKS.indexOf(W)), first = c.masks.size ? null : within(out, c.env, () => joinedIn(c.e))
      if (first && BYTES[first] > BYTES[W] && !truthOf(c, first)) return null
      const has = [...c.masks.keys()].reduce((a, k) => a && of(a) <= of(k) ? a : k, null)
      m = within(c.slot, c.env, () => { const v = has ? remask(c.masks.get(has).map(cloneNode), has, W) : test(c.e, W); return v && hold(v) })
      if (!m) return null
      c.masks.set(W, m)
    }
    return m.map(cloneNode)
  }
  /** The mask of `c` in lanes of `W`: all ones where a pass's truth holds. */
  const test = (c, W) => {
    c = bare(c)
    if (invariant(c)) return all(W, () => ['i32x4.splat', ['i32.sub', i32(0), ['i32.ne', cloneNode(c), i32(0)]]])
    const op = c[0]
    if (op === 'local.get') {
      const x = find(c[1])
      if (x && truth(c, env)) return truthOf(x, W)
      return unequal('eq', c, i32(0), W, true)
    }
    if (op === 'i32.eqz') {
      if (!truth(c[1], env)) return unequal('eq', c[1], i32(0), W)
      const m = test(c[1], W)
      return m && m.map(p => ['v128.not', p])
    }
    if (op === 'i64.eqz') { const v = value(c[1], 'i64'); return v && remask(v.map(x => ['i64x2.eq', x, zero()]), 'i64', W) }
    const p = choiceOf(c)
    if (p && truth(p[0], env) && truth(p[1], env)) {
      const known = (x, k) => isI32Const(x) && constNum(x) === k
      const cond = bare(p[2]), yes = known(p[0], 1) || nodeEqual(p[0], cond), no0 = known(p[1], 0) || nodeEqual(p[1], cond)
      const m = test(cond, W)
      if (!m) return null
      if (yes || no0) { const x = test(yes ? p[1] : p[0], W); return x && m.map((q, k) => [yes ? 'v128.or' : 'v128.and', q, x[k]]) }
      if (known(p[0], 0) || known(p[1], 1)) { const lo = known(p[0], 0), x = test(lo ? p[1] : p[0], W); return x && m.map((q, k) => lo ? ['v128.andnot', x[k], q] : ['v128.or', x[k], ['v128.not', q]]) }
      const h = hold(m), a = test(p[0], W), b = a && test(p[1], W)
      return b && blend(a, b, h)
    }
    if ((op === 'i32.and' || op === 'i32.or' || op === 'i32.xor') && truth(c, env)) {
      const F = joinedIn(c), J = BYTES[F] > BYTES[W] ? F : W, a = test(c[1], J), b = a && test(c[2], J)
      return b && remask(a.map((q, k) => ['v128.' + op.slice(4), q, b[k]]), J, W)
    }
    const m = COMPARE.exec(op)
    if (!m) return unequal('eq', c, i32(0), W, true)
    if (m[1] === 'i32') return unequal(m[2], c[1], c[2], W, false, m[3])
    if (m[1] === 'f64') return doubles(m[2], c[1], c[2], W)
    if (m[1] === 'i64' && m[3] === '_u') return no(`${op}: no lane comparison`)
    const T = m[1], v = values([c[1], c[2]], T)
    return v && remask(each(T, `${SHAPE[T]}.${m[2]}${m[3] ?? ''}`, v), MASK[T], W)
  }
  // Two words compared in the narrowest lanes that hold both whole, no narrower than they are read
  const unequal = (rel, a, b, W, flip = false, sign = '') => {
    const p = wide(a, range(a, env)), q = wide(b, range(b, env)), least = Math.max(readAs(a), readAs(b))
    const T = NARROWER.find(T => BYTES[T] >= least && common(p, q, T)), v = values([a, b], T)
    if (!v) return null
    const s = sign ? signOf(sign, p, q, T) : ''
    const m = flip && rel === 'eq' ? each(T, `${SHAPE[T]}.ne`, v) : each(T, `${SHAPE[T]}.${rel}${s}`, v)
    return remask(m, T, W)
  }
  /** The bytes of the lanes a word is at hand in: a choice's, those its condition is found in. */
  const readAs = (e) => {
    if (invariant(e)) return 1
    if (LOAD_OPS[e[0]]) return BYTES[LOAD_OPS[e[0]]]
    if (e[0] === 'local.get') { const c = find(e[1]); return c ? readCellAs(c) : 1 }
    const p = choiceOf(e)
    if (p) return Math.min(4, Math.max(readAs(p[0]), readAs(p[1]), BYTES[natural(p[2])]))
    let most = 1
    for (let i = 1; i < e.length; i++) if (isArr(e[i]) && e[i][0] !== 'result') most = Math.max(most, readAs(e[i]))
    return Math.min(4, most)
  }
  const readCellAs = (c) => c.serial ? BYTES[c.serial.phi?.T] ?? 4 : c.of ? readCellAs(c.of) : c.e && ofWord(c.e[0]) ? within(out, c.env, () => readAs(c.e[1])) : c.lanes.size ? Math.min(...[...c.lanes.keys()].map(L => BYTES[L] ?? 4))
    : c.cond ? Math.min(4, Math.max(readCellAs(c.a), readCellAs(c.b), BYTES[foundIn(c.cond)])) : within(out, c.env, () => readAs(c.e))
  // Whether a Number is a word converted, or a constant that is one: `d === 0` over a Uint32Array's
  // element compares the words, whatever else reads `d` as a double.
  const ofWord = (op) => op === 'f64.convert_i32_s' || op === 'f64.convert_i32_u'
  const isWord = (e) => {
    const c = constValue(e)
    if (c != null) return Number.isInteger(c) && c >= I32_MIN && c < 2 ** 32
    if (e[0] !== 'local.get') return ofWord(e[0])
    let x = find(e[1])
    while (x?.of) x = x.of
    return !!x && !x.serial && !x.cond && !!x.e && ofWord(x.e[0])
  }
  // Two Numbers compared. Between singles a single's comparison is the double's (IEEE 754-2019
  // §5.11). Against a double d no single need equal, the comparison is with f, its nearest single,
  // by the strictness the tie needs: x and d lie on one side of f for every other x (§4.3.1), and at
  // x = f the truth is f's own against d.
  const doubles = (rel, a, b, W) => {
    if (isWord(a) && isWord(b)) {
      // (by one reading of both words: signed, or unsigned)
      const r = [range(a, env), range(b, env)], sign = r.every(x => x && x.hi <= I32_MAX) ? '_s' : r.every(x => x && x.lo >= 0) ? '_u' : null
      const [x, y] = [a, b].map(e => { const c = constValue(e); return c == null ? e : i32(c | 0) })
      if (sign) return unequal(rel, x, y, W, false, rel === 'eq' || rel === 'ne' ? '' : sign)
    }
    if (nearWord(a, b)) return asWord(rel, a, b, W)
    if (nearWord(b, a)) return asWord(FLIP[rel], b, a, W)
    const sa = single(a), sb = single(b), other = (e) => constValue(e) != null || (invariant(e) && typeOf(e) === 'f64')
    if (sa && sb) { const v = values([a, b], 'f32'); return v && remask(each('f32', `f32x4.${rel}`, v), 'i32', W) }
    if (sb && other(a) && !sa) return against(FLIP[rel], b, a, W)
    if (sa && other(b)) return against(rel, a, b, W)
    const v = values([a, b], 'f64')
    return v && remask(each('f64', `f64x2.${rel}`, v), 'i64', W)
  }
  // A word against a Number every pass shares is the word against another, the nearest whole one to that side: `x < d` is
  // `x <= ceil(d) - 1`, as near as the word can come (`k`), and none holds where that is past its every value (`on`).
  const nearWord = (x, d) => { const r = isWord(x) && invariant(d) && typeOf(d) === 'f64' ? range(x, env) : null; return !!r && (r.hi <= I32_MAX || r.lo >= 0) }
  const asWord = (rel, x, d, W) => {
    const r = range(x, env), signed = r.hi <= I32_MAX, c = constValue(d), f = (op, ...of) => ['f64.' + op, ...of.map(cloneNode)], k = (c) => f('const', c)
    const not = rel === 'ne', up = rel === 'gt' || rel === 'ge', even = not || rel === 'eq'
    const q = even ? d : rel === 'le' ? f('floor', d) : rel === 'gt' ? f('add', f('floor', d), k(1)) : rel === 'ge' ? f('ceil', d) : f('sub', f('ceil', d), k(1))
    const on = even ? ['i32.and', f('eq', d, f('trunc', d)), ['i32.and', f('ge', d, k(r.lo)), f('le', d, k(r.hi))]] : up ? f('le', q, k(r.hi)) : f('ge', q, k(r.lo))
    const near = [`i32.trunc_sat_f64_${signed ? 's' : 'u'}`, even ? cloneNode(d) : up ? f('max', q, k(r.lo)) : f('min', q, k(r.hi))]
    near.numHull = { lo: r.lo, hi: r.hi, int: true }
    const [to, how] = [even ? 'eq' : up ? 'ge' : 'le', even ? '' : signed ? '_s' : '_u']
    if (c != null) {
      const w = even ? c : rel === 'le' ? Math.floor(c) : rel === 'lt' ? Math.ceil(c) - 1 : rel === 'gt' ? Math.floor(c) + 1 : Math.ceil(c)
      if (even ? !(w >= r.lo && w <= r.hi && Number.isInteger(w)) : up ? !(w <= r.hi) : !(w >= r.lo)) return all(W, () => not ? ['v128.not', zero()] : zero())
      return unequal(not ? 'ne' : to, x, i32((up ? Math.max(w, r.lo) : Math.min(w, r.hi)) | 0), W, false, how)
    }
    const m = unequal(to, x, near, W, false, how)
    const held = m && m.map(p => ['v128.and', p, ['i32x4.splat', ['i32.sub', i32(0), cloneNode(on)]]])
    return held && (not ? held.map(p => ['v128.not', p]) : held)
  }
  const STRICT = { lt: 'lt', le: 'lt', gt: 'gt', ge: 'gt' }, TIED = { lt: 'le', le: 'le', gt: 'ge', ge: 'ge' }
  const HOLDS = { lt: (x, y) => x < y, le: (x, y) => x <= y, gt: (x, y) => x > y, ge: (x, y) => x >= y }
  const against = (rel, x, d, W) => {
    const v = value(x, 'f32'), c = constValue(d), f = c == null ? null : Math.fround(c)
    if (!v) return null
    if (c != null) {
      const F = ['f32x4.splat', ['f32.const', f]]
      const m = rel === 'eq' || rel === 'ne' ? v.map(() => { const w = rel === 'eq' ? '0' : '-1'; return ['v128.const', 'i32x4', w, w, w, w] })
        : v.map(p => [`f32x4.${HOLDS[rel](f, c) ? TIED[rel] : STRICT[rel]}`, p, cloneNode(F)])
      return remask(m, 'i32', W)
    }
    const F = () => ['f32x4.splat', ['f32.demote_f64', cloneNode(d)]], h = hold(v)
    const tie = (r) => ['i32x4.splat', ['i32.sub', i32(0), [`f64.${r}`, ['f64.promote_f32', ['f32.demote_f64', cloneNode(d)]], cloneNode(d)]]]
    return remask(h.map(p => {
      const eq = ['v128.and', ['f32x4.eq', cloneNode(p), F()], tie('eq')]
      return rel === 'eq' ? eq : rel === 'ne' ? ['v128.not', eq] : ['v128.or', [`f32x4.${STRICT[rel]}`, p, F()], ['v128.and', ['f32x4.eq', cloneNode(p), F()], tie(rel)]]
    }), 'i32', W)
  }

  // ---- statements ----
  // Whether a condition may be what keeps an access in its array: a comparison of the counter, or of
  // what no pass changes. (One of a pass's data says nothing of an address the counter sets.)
  const counted = new Set()
  const readsCounter = (n) => isArr(n) && !LOAD_OPS[n[0]] && (n[0] === 'local.get' ? moves(n[1]) || counted.has(n[1]) : n.some(readsCounter))
  for (let grew = true; grew;) { grew = false; for (const [name, vs] of sets) if (!counted.has(name) && vs.some(readsCounter)) { counted.add(name); grew = true } }
  const armed = (v) => { for (let g = guardOf(v); g; g = g.up) if (!g.act) return true; return false }
  const guards = (c, v = env) => {
    c = bare(c)
    if (!isArr(c) || isI32Const(c)) return false
    if (invariant(c) || readsCounter(c)) return true
    if (c[0] === 'i32.and' || c[0] === 'i32.or' || c[0] === 'i32.xor' || c[0] === 'i32.eqz') return c.slice(1).some(x => guards(x, v))
    // (a local set by what it held before reads the set before, `s = s & x`)
    if (c[0] === 'local.get') { const x = find(c[1], v); return !!x && !x.of && !x.cond && !x.serial && guards(x.e, x.env) }
    const p = choiceOf(c)
    return !!p && p.some(x => guards(x, v))
  }
  const touches = (n) => isArr(n) && (!!LOAD_OPS[n[0]] || !!STORE_OPS[n[0]] || n.some(touches))
  // What stands under a guard is read and stored for every pass of a strip, taken or not: the strips run where memory
  // holds all the loop would sweep. (A place of each pass's own is masked to the first bytes where the pass takes no part.)
  const swept = new Set()
  const sweeps = (n) => {
    if (!isArr(n)) return true
    if (!n.slice(1).every(sweeps)) return false
    if (!LOAD_OPS[n[0]] && !STORE_OPS[n[0]]) return true
    const own = places.get(n), p = own.as ?? own
    if (p.kind !== 'each') { if (p.site !== p.at) return false; swept.add(p) }
    return true
  }

  /** The mask of an arm's own passes: every condition about it, and of a loop's, those still in it (`act`, in lanes `W`). */
  const inArm = (g, W) => {
    const m = g.act ? remask(g.act.map(get), g.W, W) : truthOf(g.cond, W), up = m && g.up ? inArm(g.up, W) : null
    if (!m || (g.up && !up)) return null
    if (g.act && !up) return m
    return m.map((p, k) => g.yes || g.act ? up ? ['v128.and', up[k], p] : p : up ? ['v128.andnot', up[k], p] : ['v128.not', p])
  }
  const store = (s, guard) => {
    const p = places.get(s), T = p.lane, v = value(s[s.length - 1], T)
    if (!v) return false
    if (p.kind === 'stride') {
      if (guard) return !!no('a strided store under a condition')
      const per = Math.min(N, 16 / BYTES[T]), h = hold(v)
      for (let L = 0; L < N; L++) emit([p.op, ...operands(p, p.c * L), [`${SHAPE[T]}.extract_lane${BYTES[T] < 4 ? '_u' : ''}`, L % per, cloneNode(h[Math.floor(L / per)])]])
      return true
    }
    const by = -back(p)
    let parts = p.kind === 'back' ? reversed(v, T) : v
    if (guard) {
      const m = inArm(guard, MASK[T])
      if (!m) return false
      parts = blend(parts, whole(p, by), p.kind === 'back' ? reversed(m, MASK[T]) : m)
    }
    const size = N * BYTES[T]
    if (size >= 16) parts.forEach((x, k) => emit(['v128.store', ...operands(p, by + 16 * k), x]))
    else emit(size === 8 ? ['i64.store', ...operands(p, by), ['i64x2.extract_lane', 0, parts[0]]]
      : size === 4 ? ['i32.store', ...operands(p, by), ['i32x4.extract_lane', 0, parts[0]]]
      : ['i32.store16', ...operands(p, by), ['i16x8.extract_lane_u', 0, parts[0]]])
    return true
  }
  // ---- folds ----
  // Each lane folds the passes it runs into an accumulator of its own (folds.js), a vector of terms a strip each into one.
  const accs = new Map(), ordered = []
  let opened = false
  const exactly = new Map(), again = []
  // (whether a Number's sum or product rounds in another order than the loop's)
  let turned = false
  /** Every sum of `fold`'s is to be exact, the most a pass adds past what its other terms do `r`'s. */
  const within53 = (fold, r) => exactly.set(fold, (exactly.get(fold) ?? 0) + Math.max(1, Math.abs(r.lo), Math.abs(r.hi)))
  /** The accumulator the next vector of terms goes into, of those of `key`: `start` in every lane ahead of the strips. */
  const accumulator = (fold, key, start, rest) => {
    let own = accs.get(fold)
    if (!own) accs.set(fold, own = new Map())
    let a = own.get(key)
    if (!a) own.set(key, a = { names: [], next: 0, ...rest })
    const k = a.next++ % ACCUMULATORS
    if (!a.names[k]) {
      a.names[k] = k ? `${a.names[0]}_${k}` : temp('v128', 'simd_acc')
      if (k) decls.push(['local', a.names[k], 'v128'])
      init.push(['local.set', a.names[k], start])
    }
    return a.names[k]
  }
  const gather = (fold, key, start, op, parts, rest) => { for (const p of parts) { const a = accumulator(fold, key, start, { op, ...rest }), s = ['local.set', a, [op, get(a), p]]; if (stop) late.push(s); else emit(s) } return true }
  /** A mask lanes narrower than a vector of the strip would leave part of it unset: the widths that fill one. */
  const filled = (T) => N * BYTES[T] >= 16
  const masked = (v, guard, L, none) => {
    if (!v || !guard) return v
    const m = inArm(guard, MASK[L])
    return m && blend(v, all(L, () => none), m)
  }
  // The width a condition is found in
  const natural = (c, W = 'i8') => {
    const widest = (a, b) => MASKS.indexOf(a) > MASKS.indexOf(b) ? a : b
    c = bare(c)
    if (!isArr(c) || invariant(c)) return W
    if (c[0] === 'local.get') { const x = find(c[1]); return !x ? W : x.masks.size ? widest(W, [...x.masks.keys()][0]) : x.e && truth(c, env) ? within(out, x.env, () => natural(x.e, W)) : widest(W, x.cond ? 'i32' : 'i8') }
    const m = COMPARE.exec(c[0])
    if (!m) return c[0] === 'i64.eqz' ? 'i64' : c.slice(1).reduce((w, x) => isArr(x) && x[0] !== 'result' ? natural(x[0] === 'then' || x[0] === 'else' ? x[1] : x, w) : w, W)
    const word = m[1] !== 'f64' || isWord(c[1]) && isWord(c[2]) ? null : nearWord(c[1], c[2]) ? c[1] : nearWord(c[2], c[1]) ? c[2] : null
    if (word) { const p = range(word, env); return widest(W, NARROWER.find(T => BYTES[T] >= readAs(word) && common(p, p, T)) ?? 'i32') }
    if (m[1] === 'f64' && !(isWord(c[1]) && isWord(c[2]))) return widest(W, single(c[1]) && (single(c[2]) || constValue(c[2]) != null) || single(c[2]) && constValue(c[1]) != null ? 'i32' : 'i64')
    if (m[1] !== 'i32' && m[1] !== 'f64') return widest(W, MASK[m[1]])
    const p = wide(c[1], range(c[1], env)) ?? ANY, q = wide(c[2], range(c[2], env)) ?? ANY, least = Math.max(readAs(c[1]), readAs(c[2]))
    return widest(W, NARROWER.find(T => BYTES[T] >= least && common(p, q, T)) ?? 'i32')
  }
  /** The width to join the comparisons of `c` in: the least of those they are found in. (A truth turned over is turned
   *  where it is read.) */
  const joinedIn = (c) => {
    c = bare(c)
    if (c[0] === 'i32.eqz') return 'i8'
    const p = choiceOf(c), of = p && truth(p[0], env) && truth(p[1], env) ? p : (c[0] === 'i32.and' || c[0] === 'i32.or' || c[0] === 'i32.xor') && truth(c, env) ? [c[1], c[2]] : null
    return of ? of.filter(x => !invariant(x)).map(joinedIn).reduce((a, b) => a && BYTES[a] <= BYTES[b] ? a : b, null) ?? 'i8' : natural(c)
  }
  /** The width the mask of the condition `c` is at hand in. */
  const foundIn = (c) => c.masks.size ? [...c.masks.keys()][0] : c.e ? within(out, c.env, () => natural(c.e)) : 'i8'
  const armWidth = (g) => { const w = g.act ? g.W : natural(g.cond.e ?? ['local.get', '']), u = g.up ? armWidth(g.up) : 'i8'; return MASKS.indexOf(w) > MASKS.indexOf(u) ? w : u }
  /** Lanes of `T` added in pairs up to words. */
  const pairwise = (parts, T, sign) => {
    for (; T !== 'i32'; T = T === 'i8' ? 'i16' : 'i32') parts = parts.map(p => [`${SHAPE[T === 'i8' ? 'i16' : 'i32']}.extadd_pairwise_${SHAPE[T]}_${sign}`, p])
    return parts
  }
  // The words doubles are cut to, two to a vector as the conversion leaves them, its other lanes zero; or null
  const twos = (x, guard) => {
    const w = guard ? null : conversion(x)
    if (!w || exact(w.x) || single(w.x) || !(w.how === 'sat' || w.how === 'usat' || truncated(range(w.x, env)))) return null
    return value(w.x, 'f64')?.map(p => truncate(p, 'f64', w.how[0] === 'u', true)) ?? null
  }
  // Vectors whose lanes add up to what the word `x` comes to over the strip's passes, in any order: `{ lanes, parts, minus }`
  const summed = (x, guard) => {
    // a count under a condition: the mask's own lanes, each -1
    const p = truth(x, env) && !invariant(x) ? [i32(1), i32(0), x] : choiceOf(x), k = p ? [constWord(p[0]), constWord(p[1])] : [constWord(x), 0]
    if (p ? k[0] === 0 && k[1] != null || k[1] === 0 && k[0] != null : k[0] != null && guard) {
      const yes = p && k[0] === 0 ? k[1] : k[0], flip = !!p && k[0] === 0
      let W = p ? natural(p[2]) : 'i8'
      if (guard) { const w = armWidth(guard); if (MASKS.indexOf(w) > MASKS.indexOf(W)) W = w }
      W = MASKS.slice(MASKS.indexOf(W)).find(filled)
      let m = p ? test(p[2], W) : null
      if (p && !m) return null
      if (flip) m = m.map(v => ['v128.not', v])
      if (guard) { const g = inArm(guard, W); if (!g) return null; m = m ? m.map((v, i) => ['v128.and', v, g[i]]) : g }
      const one = yes === 1 || yes === -1, bits = W === 'i64' ? 64 : 8 * BYTES[W]
      if (one || bits > 32 || fits(span(yes, yes), bits) === 'b' || fits(span(yes, yes), bits) === 's') {
        if (!one) m = m.map(v => ['v128.and', v, [`${SHAPE[W]}.splat`, W === 'i64' ? ['i64.const', yes] : i32(yes)]])
        return { lanes: W === 'i64' ? 'i64' : 'i32', parts: W === 'i64' ? m : pairwise(m, W, 's'), minus: yes === 1 }
      }
    }
    if (!guard && x[0].endsWith('.mul') && filled('i16')) {
      // a product of two shorts: the multiply that adds its neighbours
      const a = range(x[1], env), b = range(x[2], env), r = range(x, env), fit = (r) => { const f = fits(r, 16); return f === 's' || f === 'b' }
      if (fit(a) && fit(b) && !fits(r, 16) && !(a.lo === -32768 && b.lo === -32768)) { const v = values([x[1], x[2]], 'i16'); return v && { lanes: 'i32', parts: each('i16', 'i32x4.dot_i16x8_s', v), minus: false } }
    }
    const pairs = twos(x, guard)
    if (pairs) return { lanes: 'i32', parts: pairs, minus: false }
    const r = wide(x, range(x, env))
    let best = null
    for (const T of NARROWER) {
      const kind = filled(T) ? T === 'i32' ? 's' : fits(r, 8 * BYTES[T]) : null
      if (!kind) continue
      const cost = lanesFor(x, T).cost + (T === 'i32' ? count(T) : T === 'i16' ? 2 * count(T) : 3 * count(T))
      if (!best || cost < best.cost) best = { T, kind, cost }
    }
    if (!best) return null
    const { T, kind } = best, v = masked(value(x, T), guard, T, zero())
    return v && { lanes: 'i32', parts: pairwise(v, T, kind === 's' ? 's' : 'u'), minus: false }
  }
  const constWord = (x) => { const c = constValue(x); return c != null && Number.isInteger(c) && c >= I32_MIN && c < 2 ** 32 ? c | 0 : null }
  // Whether a Number is a word converted, on every path of it (none of them -0)
  const whole0 = (e, v = env) => {
    const c = constValue(e)
    if (c != null) return Number.isInteger(c) && !Object.is(c, -0) && c >= I32_MIN && c <= I32_MAX
    if (e[0] === 'local.get') { let x = find(e[1], v); while (x?.of) x = x.of; return !!x && !x.serial && (x.cond ? wholeCell(x.a) && wholeCell(x.b) : !!x.e && whole0(x.e, x.env)) }
    if (ofWord(e[0])) return true
    const p = choiceOf(e)
    return !!p && whole0(p[0], v) && whole0(p[1], v)
  }
  const wholeCell = (c) => c.of ? wholeCell(c.of) : c.serial ? false : c.cond ? wholeCell(c.a) && wholeCell(c.b) : whole0(c.e, c.env)
  /** How the words `x` comes to are signed: 's', 'u', or null where it is no word, or a Number computed but not whole. */
  const wordly = (x) => { const r = typeOf(x) === 'i32' || exact(x) ? wide(x, range(x, env)) : null; return !r || r.lo < I32_MIN ? null : r.hi <= I32_MAX ? 's' : r.lo >= 0 && r.hi < 2 ** 32 ? 'u' : null }
  const folded = ({ fold, x, minus }, guard) => {
    const { type, op } = fold
    if (op === 'min' || op === 'max') return furthest(fold, x, guard)
    if (type === 'i32' && op === 'add') {
      const s = summed(x, guard)
      return !!s && gather(fold, s.lanes, zero(), `${SHAPE[s.lanes]}.${s.minus !== minus ? 'sub' : 'add'}`, s.parts, { L: s.lanes })
    }
    if (type === 'i32' && op !== 'mul') {
      const pairs = op === 'and' ? null : twos(x, guard)
      if (pairs) return gather(fold, 'i32', zero(), 'v128.' + op, pairs, { L: 'i32', sign: 's' })
      const r = wide(x, range(x, env)), T = NARROWER.find(T => filled(T) && BYTES[T] >= readAs(x) && (T === 'i32' || fits(r, 8 * BYTES[T])))
      if (!T) return false
      const sign = T === 'i32' || fits(r, 8 * BYTES[T]) === 's' ? 's' : 'u'
      if (op === 'and' && sign === 'u') opened = true
      const none = [`${SHAPE[T]}.splat`, i32(NEUTRAL.i32[op])], v = masked(value(x, T), guard, T, none)
      return !!v && gather(fold, T, none, 'v128.' + op, v, { L: T, sign })
    }
    if (type === 'i32' || type === 'i64') {
      if (!filled(type)) return false
      const none = [`${SHAPE[type]}.splat`, neutral(type, op)], v = masked(value(x, type), guard, type, none)
      return !!v && gather(fold, type, none, op === 'add' || op === 'mul' ? `${SHAPE[type]}.${minus ? 'sub' : op}` : 'v128.' + op, v, { L: type })
    }
    // A Number's sum of words is a word's, in lanes no sum of them overflows: the same where every sum of the loop's is
    // exact, as none is from a fraction, or beside a term that rounds it.
    const sums = type === 'f64' && op === 'add' && !(inOrder && fold.rounds) && (fold.start == null || Number.isInteger(fold.start))
    const sign = sums && filled('i32') ? wordly(x) : null
    if (sign) {
      const s = sign === 's' ? summed(x, guard) : lanesUp(masked(value(x, 'i32'), guard, 'i32', zero()))
      if (!s) return false
      const r = wide(x, range(x, env)), S = sign
      within53(fold, r)
      return gather(fold, 'i64', zero(), `i64x2.${s.minus !== minus ? 'sub' : 'add'}`, s.lanes === 'i64' ? s.parts
        : hold(s.parts).map(p => ['i64x2.add', [`i64x2.extend_low_i32x4_${S}`, p], [`i64x2.extend_high_i32x4_${S}`, cloneNode(p)]]), { L: 'i64', of: 's' })
    }
    if (!filled(type)) return false
    // (whole Numbers in their own lanes: a sum of them rounds in no order)
    const whole = sums && inOrder ? range(x, env) : null
    if (whole53(whole)) {
      const none = ['f64x2.splat', ['f64.const', '-0']], v = masked(value(x, type), guard, type, none)
      if (!v) return false
      within53(fold, whole)
      return gather(fold, type, none, `f64x2.${minus ? 'sub' : 'add'}`, v, { L: type })
    }
    const none = [`${SHAPE[type]}.splat`, op === 'add' ? [type + '.const', '-0'] : neutral(type, op)], v = masked(value(x, type), guard, type, inOrder ? none : op === 'add' ? zero() : none)
    if (!v) return false
    if (inOrder) { ordered.push({ fold, minus, v: hold(v) }); return true }
    turned = true
    return gather(fold, type, none, `${SHAPE[type]}.${minus ? 'sub' : op}`, v, { L: type })
  }
  const lanesUp = (parts) => parts && { lanes: 'i32', parts, minus: false }
  // The least or the greatest of a pass's: over words in the narrowest lanes that hold them, over doubles that are singles in theirs
  const furthest = (fold, x, guard) => {
    const { type, op, by } = fold, whole = type === 'i32' ? 's' : type === 'f64' && whole0(x) ? wordly(x) : null
    if (whole) {
      const r = wide(x, range(x, env)), T = NARROWER.find(T => filled(T) && BYTES[T] >= readAs(x) && (T === 'i32' || fits(r, 8 * BYTES[T])))
      if (!T) return false
      const own = type === 'i32' && T === 'i32', sign = T === 'i32' ? whole : r.lo < 0 ? 's' : 'u', b = 8 * BYTES[T]
      const least = op === 'max' ? sign === 's' ? -(2 ** (b - 1)) : 0 : sign === 's' ? 2 ** (b - 1) - 1 : 2 ** b - 1
      const none = [`${SHAPE[T]}.splat`, i32(least | 0)], v = masked(value(x, T), guard, T, none)
      if (!v) return false
      if (!own) opened = true
      return gather(fold, T, own ? ['i32x4.splat', get(fold.name)] : none, `${SHAPE[T]}.${op}_${sign}`, v, { L: T, sign, own })
    }
    if (type[0] === 'i') return false
    // (a comparison keeps the zero it met first, or last, and lanes meet them in another order: where an extreme that
    // starts short of zero comes out as one, and it may be either, the loop runs again as written)
    const past = fold.start == null ? NaN : op === 'max' ? fold.start : -fold.start
    if (by === 'test' && !vecState.relaxF32 && !(fold.late ? past > 0 || plain0(x) && fold.start != null && !Object.is(fold.start, -0) : past >= 0 || plain0(x))) {
      if (serial || [...at.places.values()].some(p => p.store)) return false
      again.push(fold.name)
    }
    const L = type === 'f64' && single(x) && filled('f32') ? 'f32' : type
    if (!filled(L)) return false
    const own = L === type, none = [`${SHAPE[L]}.splat`, neutral(L, op)], v = masked(value(x, L), guard, L, none)
    return !!v && gather(fold, L, own ? [`${SHAPE[L]}.splat`, get(fold.name)] : none, `${SHAPE[L]}.${by === 'test' ? 'p' : ''}${op}`, v, { L, own })
  }
  // What the accumulators come to, in the local they fold for
  const landed = (fold, own) => {
    const { name, type, op, by, canon } = fold
    for (const { names, op: lanes, L, sign, own: whole, of } of own.values()) {
      const S = SHAPE[L], both = lanes.replace(/\.sub$/, '.add'), first = names[0]
      // (in pairs, and those in pairs: one add waits for no more than two)
      for (let some = names.length; some > 1;) { const h = (some + 1) >> 1; for (let k = h; k < some; k++) land.push(['local.set', names[k - h], [both, get(names[k - h]), get(names[k])]]); some = h }
      let left = 16 / BYTES[L]
      // (halves folded into each other, down to what the lanes' own scalars finish)
      const last = op === 'min' || op === 'max' ? 1 : 4
      while (left > last) { const h = left * BYTES[L] / 2; land.push(['local.set', first, [both, get(first), shuffle(get(first), get(first), k => k < h ? k + h : k)]]); left /= 2 }
      const lane = (k) => [`${S}.extract_lane${BYTES[L] < 4 && L[0] === 'i' ? '_' + (sign ?? 's') : ''}`, k, get(first)], scalar = HELD[L]
      let v = lane(0)
      for (let k = 1; k < left; k++) v = [`${scalar}.${op}`, v, lane(k)]
      const far = op === 'min' || op === 'max'
      if (scalar === 'i64' && type === 'i32') v = ['i32.wrap_i64', v]
      if (of) v = ['f64.convert_i64_s', v]
      if (scalar === 'i32' && type === 'f64') v = [`f64.convert_i32_${L === 'i32' ? sign : 's'}`, v]
      if (scalar === 'f32' && type === 'f64') v = ['f64.promote_f32', v]
      if (whole) land.push(['local.set', name, v])
      else if (far && (type === 'i32' || by === 'test')) {
        const t = temp(type, 'far')
        land.push(['local.set', t, v], ['local.set', name, ['select', get(t), get(name), [`${type}.${op === 'max' ? 'gt' : 'lt'}${type === 'i32' ? '_s' : ''}`, get(t), get(name)]]])
      } else land.push(['local.set', name, [`${type}.${op}`, get(name), v]])
      if (canon) land.push(['local.set', name, ['select', cloneNode(canon), get(name), [`${type}.ne`, get(name), get(name)]]])
    }
  }

  // (a flag: whether any pass set it)
  const taken = new Map(), later = []
  const run = (list, guard) => {
    for (const s of list) {
      if (!isArr(s)) continue
      if (tail.has(s)) { later.push([s, env]); continue }
      if (!guard) for (const g of groups) if (g.first === s) emit(g.slot = ['__seq__'])
      const terms = folding?.terms.get(s)
      if (terms && !terms.every(t => folded(t, guard))) return false
      if (terms && s[0] === 'if') continue
      if (s[0] === 'local.set') {
        if (folding?.held.has(s[1])) continue
        if (asks === s[1]) {
          const w = armWidth(guard), W = MASKS.slice(MASKS.indexOf(w)).find(filled) ?? 'i64', m = inArm(guard, W)
          if (!m) return false
          asked.push({ W, own: m.map(p => { const t = temp('v128', 'ask'); emit(['local.set', t, p]); return t }) })
          continue
        }
        if (flags.has(s[1])) {
          const W = N >= 16 ? 'i8' : N >= 8 ? 'i16' : N >= 4 ? 'i32' : 'i64', m = inArm(guard, W)
          if (!m) return false
          if (!taken.has(s[1])) taken.set(s[1], temp('v128', 'lv'))
          emit(['local.set', taken.get(s[1]), ['v128.or', get(taken.get(s[1])), m[0]]])
          continue
        }
        if (serial?.names.has(s[1])) { env = bind(s[1], carriedAt(s, s[1]), env); continue }
        if (nest?.shared.has(s[1])) { emit(cloneNode(s)); turns++; continue }
        if (about && types.get(s[1]) === 'i32' && !spans.has(s)) { spans.set(s, termOf(s)); spans.grew ||= !!spans.get(s) }
        const slot = ['__seq__']
        emit(slot)
        env = bind(s[1], cell(s[2], env, slot), env)
        env.cell.turn = turns
        if (takes?.has(s[1])) {
          const T = types.get(s[1]), own = value(get(s[1]), T), h = own && hold(own), per = 16 / BYTES[T]
          if (!h) return false
          for (const [to, L] of takes.get(s[1])) late.push(['local.set', to, [`${SHAPE[T]}.extract_lane`, L % per, cloneNode(h[Math.floor(L / per)])]])
        }
      } else if (s[0] === 'if') { if (!either(s, guard)) return false }
      else if (s[0] === 'loop') { if (!trips(s, guard)) return false }
      else if (s[0] === 'exit') { if (!leave(s[1])) return false }
      else if (!store(s, guard)) return false
    }
    return true
  }
  // ---- loops inside the pass ----
  // (`turns`: how often a local every pass shares was set: what is made of those has one value between two)
  let turns = 0, about = null
  // What a statement adds to the word it sets, a sum of itself, by its range; or null
  const termOf = ([, name, e]) => {
    const own = (n) => isLocalGet(n, name), x = e[0] === 'i32.add' ? own(e[1]) ? e[2] : own(e[2]) ? e[1] : null : e[0] === 'i32.sub' && own(e[1]) ? e[2] : null, r = x && range(x, env)
    return r && (e[0] === 'i32.sub' ? span(-r.hi, -r.lo) : r)
  }
  /** How far the trips of the loop `s` may take the word `name`, or null: a counted loop's, each of them a sum. */
  const growth = (s, name) => {
    let lo = 0, hi = 0
    const add = (r) => { if (!r) return false; lo += Math.min(r.lo, 0); hi += Math.max(r.hi, 0); return true }
    const over = (list) => list.every(s => !isArr(s) || (s[0] === 'local.set' ? s[1] !== name || add(spans.get(s)) : s[0] === 'loop' ? !setsIn(s).has(name) || add(growth(s, name)) : s[0] !== 'if' || s.slice(2).every(over)))
    const { most } = nest.loops.get(s)
    return most < Infinity && over(s) ? span(lo * most, hi * most) : null
  }
  /** The loop `s` run by every pass of the strip at once: a local a trip takes from the one before in lanes of its own
   *  register (`phi`), what a pass leaves with in others (`out`), and where the passes leave apart, those still in it (`act`).
   *  `guard`: what holds of the passes that come to it: where none does, it is not run. */
  const trips = (s, guard) => {
    const { parts, carried, after } = nest.loops.get(s), id = fresh.next++, brk = `$__nest_brk${id}`, label = `$__nest${id}`
    const outer = about, base = env, kept = new Map(), phis = new Map(), own = ['__seq__'], slot = ['__seq__'], past = ['__seq__']
    // (a sum known to stay within halves is one of halves)
    const known = new Map(), rangeOf = (name) => {
      if (!known.has(name)) {
        const c = types.get(name) === 'i32' ? find(name, base) : null, from = c && rangeOfCell(c), by = from && growth(s, name), r = by && span(from.lo + by.lo, from.hi + by.hi)
        known.set(name, r && r.lo >= I32_MIN && r.hi <= I32_MAX ? r : null)
      }
      return known.get(name)
    }
    const laneOf = (name) => !parts && N >= 8 && fits(rangeOf(name), 16) ? 'i16' : types.get(name)
    const flow = (name, of, slot) => { const c = cell(null, null, slot); c.serial = { name, range: rangeOf(name), phi: { T: laneOf(name), of } }; return c }
    // (one no pass has set yet is read past the loop only where a trip sets it)
    const entry = (name) => { const c = find(name, base); return c ? lanesOf(c, laneOf(name)) : all(laneOf(name), zero) }
    for (const name of carried) {
      const from = entry(name)
      if (!from) return false
      phis.set(name, from.map(v => { const t = temp('v128', 'phi'); emit(['local.set', t, v]); return t }))
    }
    // (left by one test for all, a local is as that trip finds it, unless the trip has set it by then)
    const plainly = (name) => !parts && phis.has(name) && s.every((e, i) => !isArr(e) || e[0] !== 'exit' || !s.slice(1, i).some(x => setsIn(x).has(name)))
    for (const name of after) if (!plainly(name)) kept.set(name, all(laneOf(name), () => temp('v128', 'out')))
    about = { brk, parts, kept, laneOf, act: null, W: null }
    let some0 = null
    if (parts || guard) {
      const W = parts ? s.reduce((w, e) => isArr(e) && e[0] === 'exit' && !invariant(e[1]) ? w ?? widthOf(e[1]) : w, null) : MASKS.slice(MASKS.indexOf(armWidth(guard))).find(filled) ?? 'i64', per = 16 / BYTES[W]
      const come = guard ? inArm(guard, W) : all(W, () => ['v128.const', SHAPE[W], ...Array.from({ length: per }, (_, i) => i < N ? '-1' : '0')])
      if (!come) { about = outer; return false }
      const act = come.map(v => { const t = temp('v128', 'act'); emit(['local.set', t, v]); return t })
      if (parts) about.act = act, about.W = W
      if (guard) some0 = some(act.map(get))
      if (parts) guard = { act, W, up: null }
    }
    const body = within(own, parts ? guarding(base, guard) : base, () => {
      emit(slot)
      for (const [name, of] of phis) env = bind(name, flow(name, of, slot), env)
      if (!run(s, guard)) return false
      // (what the next trip finds: each value held before the first of them is set)
      const next = []
      for (const [name, of] of phis) {
        const c = find(name)
        if (c.serial?.phi?.of === of) continue
        const v = lanesOf(c, laneOf(name))
        if (!v) return false
        next.push([of, v.map(x => { if (x[0] !== 'local.get') return x; const t = [...phis.values()].some(p => p.includes(x[1])) ? temp('v128', 'lv') : null; if (t) emit(['local.set', t, x]); return t ? get(t) : x })])
      }
      for (const [of, v] of next) of.forEach((t, k) => emit(['local.set', t, v[k]]))
      return true
    })
    about = outer
    if (!body) return false
    const trip = ['block', brk, looped(s, ['loop', label, own, ['br', label]])]
    emit(some0 ? ['if', some0, ['then', trip]] : trip)
    emit(past)
    for (const name of after) env = bind(name, flow(name, kept.get(name) ?? phis.get(name), past), env)
    return true
  }
  /** The `if` `s` whose test every pass answers alike, a branch of the strip's: what is read past it, `after`, leaves in lanes of its own register. */
  const forked = (s, after) => {
    const base = env, past = ['__seq__'], left = new Map([...after].map(name => [name, all(types.get(name), () => temp('v128', 'out'))]))
    const arms = [2, 3].map(i => {
      const own = [i === 2 ? 'then' : 'else']
      if (s[i]?.some(c => c.cold === true)) rare.add(own)
      return within(own, base, () => {
        if (!run((s[i] ?? []).slice(1), null)) return null
        for (const [name, of] of left) {
          const c = find(name), v = c ? lanesOf(c, types.get(name)) : all(types.get(name), zero)
          if (!v) return null
          of.forEach((t, k) => emit(['local.set', t, v[k]]))
        }
        return own
      })
    })
    if (!arms[0] || !arms[1]) return false
    emit(['if', cloneNode(s[1]), ...arms])
    turns++
    emit(past)
    for (const [name, of] of left) { const c = cell(null, null, past); c.serial = { name, phi: { T: types.get(name), of } }; env = bind(name, c, env) }
    return true
  }
  // The width a way out is told in
  const widthOf = (c) => MASKS.slice(MASKS.indexOf(natural(c))).find(filled) ?? 'i64'
  const some = (m) => ['v128.any_true', m.reduce((a, b) => ['v128.or', a, b])]
  const leave = (c) => {
    const { brk, parts, kept, laneOf, act, W } = about
    // (what a pass leaves with, where `m` holds, or every pass alike)
    const landing = (m) => {
      const own = []
      for (const [name, of] of kept) {
        const T = laneOf(name), x = find(name)
        // (made of what every pass shares, and none of it set since: made here, where it is asked for)
        const v = x.e && x.turn === turns && !x.lanes.size && invariant(x.e) ? splat(x.e, T) : lanesOf(x, T)
        if (!v) return null
        const w = m && remask(m.map(get), W, MASK[T])
        own.push(...of.map((t, k) => ['local.set', t, m ? ['v128.bitselect', v[k], get(t), w[k]] : v[k]]))
      }
      return own
    }
    if (invariant(c)) {
      const own = landing(act)
      if (!own) return false
      emit(own.length ? ['if', cloneNode(c), ['then', ...own, ['br', brk]]] : ['br_if', brk, cloneNode(c)])
      return true
    }
    if (!parts) return !!no('a way out each pass takes by itself')
    const m = test(bare(c), W)
    if (!m) return false
    const gone = m.map((v, k) => { const t = temp('v128', 'lv'); emit(['local.set', t, ['v128.and', get(act[k]), v]]); return t })
    const arm = ['then'], own = within(arm, env, () => { const own = landing(gone); if (own) own.forEach(emit); return own })
    if (!own) return false
    const stay = act.map((t, k) => ['local.set', t, ['v128.andnot', get(t), get(gone[k])]]), done = ['br_if', brk, ['i32.eqz', some(act.map(get))]]
    if (own.length) emit(['if', some(gone.map(get)), [...arm, ...stay, done]])
    else { stay.forEach(emit); emit(done) }
    return true
  }
  // The cell of a carried local past the statement `after`, null where the pass opens
  const keeps = []
  const carriedAt = (after, name) => {
    const c = cell(null, null, top)
    c.serial = { name, kept: [], after }
    keeps.push(c.serial)
    return c
  }
  const either = (s, guard) => {
    const after = nest?.forks.get(s)
    if (after) return forked(s, after)
    const c = bare(s[1]), base = env, first = ['__seq__'], last = ['__seq__']
    if (guards(c) && !s.slice(2).every(sweeps)) return !!no('an access its condition may guard')
    const cond = cell(c, env, first), sides = [['__seq__'], ['__seq__']]
    emit(first)
    for (const own of sides) emit(own)
    emit(last)
    const ends = sides.map((own, i) => within(own, guarding(under(base, c, !i), { cond, yes: !i, up: guard }), () => run((s[2 + i] ?? []).slice(1), guardOf(env)) ? { env } : null))
    if (!ends[0] || !ends[1]) return false
    arms.push({ cond, sides })
    const names = new Set()
    for (const e of ends) for (let x = e.env; x && x !== base; x = x.up) if (!x.cell.of && !x.cell.guard) names.add(x.name)
    for (const name of names) {
      if (serial?.names.has(name)) { env = bind(name, carriedAt(s, name), env); continue }
      const j = cell(null, base, last), a = find(name, ends[0].env), b = find(name, ends[1].env)
      j.cond = cond; j.a = a; j.b = b
      // (set on one arm alone, it is read where that arm ran: a path that reads it unset, legality refused)
      env = bind(name, a && b ? j : a ?? b, env)
    }
    return true
  }

  // ---- what runs pass by pass past the lanes ----
  /** The truth of `c` over the strip as a word, a bit a pass, or null. */
  const bitsOf = (c, v) => {
    const F = MASKS.find(W => N * BYTES[W] === 16), kept = ['__seq__']
    if (!F) return null
    const m = within(kept, v, () => { const W = widthOf(c), m = test(bare(c), W); return m && remask(m, W, F) })
    if (!m) return null
    out.push(...kept.slice(1))
    const t = temp('i32', 'bits')
    emit(['local.set', t, [`${SHAPE[F]}.bitmask`, m[0]]])
    return t
  }
  /** The cell `c` in pass `L`: as its lanes hold it, or made by the pass alone of what it reads, where none do or where
   *  it is one float operation of values no lanes hold; a word too (`apart`). */
  const told = (c, L) => {
    while (c?.of) c = c.of
    if (!c) return null
    if (c.serial || c.guard) return cellOf(c, L)
    c.told ??= []
    if (c.told[L]) return cloneNode(c.told[L])
    const T = typeIn(c), sign = (W) => W === 'i32' ? '' : fits(rangeOfCell(c), 8 * BYTES[W])
    if (!T) return null
    // (a comparison of words is their pass's own, as they are)
    if (T === 'i32' && c.e && truth(c.e, c.env) && !(apart && !c.masks.size && /^i32\.(?:[lg][te]|eq|ne)/.test(c.e[0]))) {
      c.bits ??= within(c.slot, c.env, () => bitsOf(c.e, c.env))
      if (c.bits) return ['i32.and', L ? ['i32.shr_u', get(c.bits), i32(L)] : get(c.bits), i32(1)]
    }
    let W = T === 'i32' ? ['i32', 'i16', 'i8'].find(W => c.lanes.has(W) && sign(W) != null) : c.lanes.has(T) ? T : undefined
    const held = (x) => x[0] === 'local.get' && !!find(x[1], c.env)?.lanes.size
    const small = !c.cond && c.e.length < 4 && c.e.every(x => !isArr(x) || plain(x) && !held(x)) && !/\.(?:div|sqrt)$/.test(c.e[0])
    if (!W && !(T === 'i32' ? apart : small) && T !== 'i64' && lanesOf(c, T)) W = T
    const v = within(c.slot, c.env, () => {
      const per = W && 16 / BYTES[W], own = c.cond && !W ? [c.a, c.b, c.cond].map(x => told(x, L)) : null
      const e = W ? [`${SHAPE[W]}.extract_lane${BYTES[W] > 2 ? '' : sign(W) === 's' ? '_s' : '_u'}`, L % per, cloneNode(c.lanes.get(W)[Math.floor(L / per)])] : own ? own.every(Boolean) ? ['select', ...own] : null : ofTail(c.e, x => passAt(x, L), x => told(x, L))
      if (!e || plain(e)) return e
      const t = temp(T, 'at')
      emit(['local.set', t, e])
      return get(t)
    })
    return v && cloneNode(c.told[L] = v)
  }
  /** The expression or statement `n` as a pass runs it: a counter as `at` has it, a cell as `tell` does. */
  const ofTail = (n, at, tell) => {
    if (!isArr(n)) return n
    if (n[0] === 'local.get') return moves(n[1]) ? at(n) : sets.has(n[1]) ? tell(find(n[1])) : cloneNode(n)
    const own = []
    for (const c of n) { const v = ofTail(c, at, tell); if (v == null) return null; own.push(v) }
    return as(n, hulled(n, own))
  }
  const passesPast = () => {
    if (!skip) {
      for (let k = 0; k < N; k++) for (const [s, v] of later) {
        const L = bl.dir === -1 ? N - 1 - k : k
        env = v
        const t = ofTail(s, x => passAt(x, L), x => told(x, L))
        if (!t) return false
        emit(t)
      }
      return true
    }
    // Only the passes a condition holds in, a round each of a loop over their bits: what they read is made anew,
    // of the elements the lanes read, ahead of what they store (no element, then, where the lanes store any: it may be
    // the one they read, by another name)
    const bits = later.map(([s, v]) => bitsOf(s[1], v))
    if (!bits.every(Boolean)) return false
    const L = temp('i32', 'k'), left = bits.length > 1 ? temp('i32', 'bits') : bits[0], at = new Map(), heads = ['__seq__'], own = ['__seq__'], memo = new Map()
    if (bits.length > 1) emit(['local.set', left, bits.map(get).reduce((a, b) => ['i32.or', a, b])])
    const place = (x) => {
      if (!at.has(x[1])) {
        const t = temp('i32', 'at'), step = x[1] === iv ? i32(1) : bl.ivs.find(k => k.name === x[1]).step
        at.set(x[1], t)
        heads.splice(1, 0, ['local.set', t, ['i32.add', x, constNum(step) === 1 && isI32Const(step) ? get(L) : ['i32.mul', get(L), cloneNode(step)]]])
      }
      return get(at.get(x[1]))
    }
    const stored = [...places.values()].some(p => p.store)
    const anew = (c) => {
      while (c?.of) c = c.of
      if (!c || c.serial || c.guard || c.e && stored && touches(c.e)) return null
      if (memo.has(c)) return cloneNode(memo.get(c))
      const parts = c.cond ? [c.a, c.b, c.cond].map(anew) : null, e = parts ? parts.every(Boolean) ? ['select', ...parts] : null : within(out, c.env, () => ofTail(c.e, place, anew)), T = e && typeIn(c)
      if (!T) return null
      const v = plain(e) ? e : get(temp(T, 'at'))
      if (v !== e) heads.push(['local.set', v[1], e])
      memo.set(c, v)
      return cloneNode(v)
    }
    for (const [i, [s, v]] of later.entries()) {
      const arm = within(own, v, () => { const all = s[2].slice(1).map(x => ofTail(x, place, x => anew(x))); return all.every(Boolean) ? all : null })
      if (!arm) return false
      if (bits.length === 1) own.push(...arm)
      else own.push(['if', ['i32.and', ['i32.shr_u', get(bits[i]), get(L)], i32(1)], ['then', ...arm]])
    }
    const label = BITS + fresh.next++, first = bl.dir === -1 ? ['i32.sub', i32(31), ['i32.clz', get(left)]] : ['i32.ctz', get(left)]
    const next = bl.dir === -1 ? ['i32.xor', get(left), ['i32.shl', i32(1), get(L)]] : ['i32.and', get(left), ['i32.sub', get(left), i32(1)]]
    const loop = ['loop', label, ['local.set', L, first], ...heads.slice(1), ...own.slice(1), ['local.set', left, next], ['br_if', label, get(left)]]
    emit(['if', get(left), ['then', ...skip === ASIDE ? [['br_if', STOP, ['i32.ge_u', ['i32.popcnt', get(left)], i32(Math.ceil(N * 3 / 4))]]] : [], loop]])
    return true
  }

  const main = ['__seq__']
  out = main
  if (serial) for (const name of serial.carried) env = bind(name, carriedAt(null, name), env)
  if (!run(list, null) || later.length && !passesPast()) return null
  if (stop || takes) emit(late)
  let bits = null
  const acting = ['__seq__'], asking = new Set(asked.flatMap(a => a.own))
  if (asks) {
    const F = MASKS.find(W => N * BYTES[W] === 16)
    if (!F || !asked.length) return null
    emit(['br_if', STOP, asked.map(a => some(a.own.map(get))).reduce((a, b) => ['i32.or', a, b])])
    bits = temp('i32', 'bits')
    within(acting, env, () => emit(['local.set', bits, [`${SHAPE[F]}.bitmask`, asked.map(a => remask(a.own.map(get), a.W, F)[0]).reduce((a, b) => ['v128.or', a, b])]]))
  }
  // (an arm that calls, or is long, runs where some pass takes it: what it leaves is read under its mask)
  for (const { cond, sides } of arms) sides.forEach((own, i) => {
    if (!holdsCall(own) && (!isLong(own.slice(1)) || unlessEqual(bare(cond.e)) === (i ? 'else' : 'then'))) return
    const W = [...cond.masks.keys()][0], m = W && truthOf(cond, W)
    if (!m) return
    const any = m.length === 1 ? m[0] : m.reduce((x, y) => [i ? 'v128.and' : 'v128.or', x, y])
    const arm = ['then', ['__seq__', ...own.slice(1)]]
    if (cond.e && farArm(bare(cond.e)) === (i ? 'else' : 'then')) rare.add(arm)
    own.splice(0, own.length, 'if', i ? ['i32.eqz', ['i8x16.all_true', any]] : ['v128.any_true', any], arm)
  })
  // (a sum with a term that rounds takes its whole ones in their place too)
  const mixed = ordered.map(o => o.fold).filter(f => exactly.has(f))
  if (mixed.length) {
    for (const f of mixed) f.rounds = true
    return strip(N, list, at, F, bl, types, fresh, consts, singles, flags, serial, folding, inOrder, nest, spans, { apart, stop, mirrored, skip, asks })
  }
  // (a fold in the loop's own order: a lane's terms after those of the lane before. A NaN stays one through the sums and
  // the products after it, and is written as the one NaN past the strips)
  for (let k = 0; k < N && ordered.length; k++) {
    const L = bl.dir === -1 ? N - 1 - k : k
    for (const { fold, minus, v } of ordered) {
      const per = 16 / BYTES[fold.type], x = [`${SHAPE[fold.type]}.extract_lane`, L % per, cloneNode(v[Math.floor(L / per)])]
      const s = [`${fold.type}.${minus ? 'sub' : fold.op}`, get(fold.name), x]
      emit(['local.set', fold.name, s])
    }
  }
  // (where no strip ran, the local holds what the loop starts from, undefined in a NaN's bits among it)
  let settles = false
  for (const { name, type, canon } of new Set(ordered.map(o => o.fold))) if (canon) { settles = true; land.push(['local.set', name, ['select', cloneNode(canon), get(name), [`${type}.ne`, get(name), get(name)]]]) }
  const body = batched(spliced([top, main]), truncs)
  // (a truth told in an arm some strips jump over)
  for (const s of body) if (isArr(s) && s[0] === 'local.set') asking.delete(s[1])
  for (const t of asking) body.unshift(['local.set', t, zero()])
  if (serial) {
    const keep = (after, L) => keeps.filter(k => k.after === after && k.kept.length).map(k => ['local.set', k.kept[L], get(k.name)])
    const pass = (list, L) => list.flatMap(s => {
      const own = s[0] === 'if' ? ['if', passAt(s[1], L), ...s.slice(2).map(a => [a[0], ...pass(a.slice(1), L)])] : passAt(s, L)
      return [cloneNode(own), ...keep(serial.from.get(s), L)]
    })
    const passes = Array.from({ length: N }, (_, L) => bl.dir === -1 ? N - 1 - L : L).flatMap(L => [...keep(null, L), ...pass(serial.list, L)])
    body.unshift(...passes)
  }
  numbered(body, (type) => temp(type, 'vn'))
  const kept = new Set([...taken.values(), ...[...accs.values()].flatMap(own => [...own.values()].flatMap(a => a.names))])
  // (an address stands for the locals it is made of, till it takes its place below)
  const addressed = new Map(nest ? groups.map(g => { const own = []; walkAst(g.p.at, { enter: n => { if (n[0] === 'local.get') own.push(n[1]) } }); return [g.name, own] }) : [])
  nested(body, new Map(decls.filter(d => !kept.has(d[1])).map(d => [d[1], d[2]])), addressed)
  // The addresses: one read once stands where it is read, any other in a local of its own.
  const heads = [], live = new Set()
  for (const s of body) walkAst(s, { enter: n => { if (n[0] === 'local.get') live.add(n) } })
  for (const g of groups) {
    g.refs = g.refs.filter(ref => live.has(ref))
    if (!g.refs.length) continue
    const low = back(g.p), node = low ? ['i32.sub', g.p.at, i32(low)] : g.p.at
    for (const ref of g.refs) ref.splice(0, 2, ...cloneNode(node))
  }
  if (!body.length) return null
  for (const [name, t] of taken) {
    init.push(['local.set', t, zero()])
    land.push(['if', ['v128.any_true', get(t)], ['then', ['local.set', name, cloneNode(flags.get(name))]]])
  }
  for (const [fold, own] of accs) landed(fold, own)
  if (again.length) {
    const from = [bl.incVar, ...(bl.ivs ?? []).map(k => k.name), ...folding.folds.keys()].map(name => [name, temp(types.get(name), 'from')])
    init.unshift(...from.map(([name, t]) => ['local.set', t, get(name)]))
    land.push(['if', again.map(name => [types.get(name) + '.eq', get(name), [types.get(name) + '.const', 0]]).reduce((a, b) => ['i32.or', a, b]),
      ['then', ...from.map(([name, t]) => ['local.set', name, get(t)])]])
  }
  return { body: [...heads, ...body], decls, init, land, bits, acting: spliced([acting]), over, opened, exactly, swept: [...swept], ordered: ordered.length > 0, settles, turned }
}

// what makes lanes, a splat aside (one value of a pass, hoisted past the strip: hoist-splats.js)
const LANES = /^(?:v128\.(?!store|any_true|const)|[if]\d+x\d+\.(?!extract_lane|all_true|bitmask|splat))/

/** The arm of an `if` that asks `c` every pass takes but where two Numbers it made are one, or null: no strip steps over
 *  it, whose passes would all have to (a gray among colors: the branch made a strip of hues 1.05 of its time on x64). */
const unlessEqual = (c) => {
  if (!isArr(c)) return null
  if (c[0] === 'i32.eqz') { const arm = unlessEqual(c[1]); return arm && (arm === 'then' ? 'else' : 'then') }
  return (c[0] === 'f64.eq' || c[0] === 'f64.ne') && constValue(c[1]) == null && constValue(c[2]) == null ? c[0] === 'f64.ne' ? 'then' : 'else' : null
}

// what a strip asks of its lanes at once, answered in a word
const TOLD = /\.(?:any_true|all_true|bitmask)$/

// (the calls that answer in lanes: each a function of its arguments alone)
const LANE_CALLS = new Set(Object.values(PPC_CALL2))

/** Lanes, and what is asked of them all, computed twice from the same lanes, of the same bytes, are computed once: the later of two
 *  equal trees of `list` reads the first, held in a local of `fresh`. A local is the value it was
 *  last set to; past an arm, one the arm sets is a value of its own. */
function numbered(list, fresh) {
  const ids = new Map(), first = new Map(), values = new Map(), scope = [0], written = []
  let clock = 0, stores = 0, scopes = 0, uses = []
  const visit = (n, parent, at) => {
    if (!isArr(n)) return String(n)
    const op = n[0]
    if (op === 'local.get') return values.get(n[1]) ?? n[1]
    if (op === 'local.set' || op === 'local.tee') {
      const k = visit(n[2], n, 2) ?? '#' + ++clock
      values.set(n[1], k)
      written.at(-1)?.add(n[1])
      return op === 'local.tee' ? k : null
    }
    // (what a loop sets is a value of its own in each trip and past it)
    if (op === 'loop') {
      const own = setsIn(n), blur = () => { for (const x of own) values.set(x, '#' + ++clock) }
      blur()
      scope.push(++scopes)
      n.forEach((c, i) => visit(c, n, i))
      scope.pop()
      blur()
      for (const x of own) written.at(-1)?.add(x)
      return null
    }
    const before = uses.length, lanes = op === 'call' && LANE_CALLS.has(n[1])
    let key = op, pure = true
    for (let i = 1; i < n.length; i++) {
      const c = n[i], arm = isArr(c) && (c[0] === 'then' || c[0] === 'else')
      if (arm) { scope.push(++scopes); written.push(new Set()) }
      const k = visit(c, n, i)
      if (arm) { scope.pop(); for (const x of written.pop()) { values.set(x, '#' + ++clock); written.at(-1)?.add(x) } }
      if (k == null) pure = false
      key += ' ' + k
    }
    if (STORE_OPS[op] || op === 'v128.store') stores++
    if (!pure || op === 'call' && !lanes || op === 'if' || op === 'then' || op === 'else' || STORE_OPS[op] || op === 'v128.store') return null
    if (LOAD_OPS[op] || op.startsWith('v128.load')) key += '@' + stores
    if (lanes || LANES.test(op) || TOLD.test(op)) {
      const had = first.get(key)
      if (had && scope.includes(had.scope)) { uses.length = before; uses.push({ had, parent, at }) }
      else first.set(key, { n, parent, at, scope: scope[scope.length - 1], name: null })
    }
    let id = ids.get(key)
    if (id === undefined) ids.set(key, id = '%' + ids.size)
    return id
  }
  list.forEach((s, i) => visit(s, list, i))
  for (const { had, parent, at } of uses) {
    if (!had.name) {
      const set = had.parent[0] === 'local.set' ? had.parent[1] : null
      had.name = set ?? fresh(TOLD.test(had.n[0]) ? 'i32' : 'v128')
      if (!set) had.parent[had.at] = ['local.tee', had.name, had.n]
    }
    parent[at] = get(had.name)
  }
}

/** A value `list` sets for one reader stands in that reader, where nothing between changes what it
 *  reads, and one nothing reads goes. A statement is what the optimizer after orders by the work that
 *  waits for it (watr's schedule), and what it keeps in a register across a call. `own`: the strip's locals, none read past
 *  it, each to its type; `made`: names that stand for an address, each to the locals it reads. */
function nested(list, own, made) {
  // (a loop's own, but for what is read past it)
  const loops = (n) => isArr(n) && (n[0] === 'loop' || n.some(loops))
  for (const s of list) if (loops(s)) for (const inner of s[0] === 'if' ? s.slice(2) : s.filter(c => isArr(c) && c[0] === 'loop')) {
    const past = new Set(), reads = (n) => { if (!isArr(n) || n === inner) return; if (n[0] === 'local.get') past.add(n[1]); n.forEach(reads) }
    list.forEach(reads)
    const from = inner[0] === 'loop' ? 2 : 1, body = inner.slice(from)
    nested(body, new Map([...setsIn(inner)].filter(x => own.has(x) && !past.has(x)).map(x => [x, own.get(x)])), made)
    inner.splice(from, inner.length - from, ...body)
  }
  const facts = (s) => {
    const r = { s, reads: [], sets: new Set(), loads: false, stores: false }
    walkAst(s, { enter: n => {
      const op = n[0]
      if (op === 'local.get') r.reads.push(n[1], ...made.get(n[1]) ?? [])
      else if (op === 'local.set' || op === 'local.tee') r.sets.add(n[1])
      else if (STORE_OPS[op] || op === 'v128.store') r.stores = true
      else if (LOAD_OPS[op] || typeof op === 'string' && op.startsWith('v128.load')) r.loads = true
    } })
    return r
  }
  const row = list.map(facts), sets = new Map(), reads = new Map(), note = (m, x, k) => { m.set(x, (m.get(x) ?? 0) + k) }
  for (const r of row) { for (const x of r.sets) note(sets, x, 1); for (const x of r.reads) note(reads, x, 1) }
  const stays = new Set()
  for (let i = row.length - 1; i >= 0; i--) {
    const r = row[i], name = r.s[1]
    if (r.s[0] !== 'local.set' || r.sets.size > 1 || sets.get(name) > 1 || !own.has(name) || reads.get(name) > 1) continue
    if (!reads.get(name)) {
      for (const x of r.reads) note(reads, x, -1)
      row.splice(i, 1)
      continue
    }
    let to = i + 1
    while (to < row.length && !row[to].reads.includes(name) && !(r.loads && row[to].stores) && !r.reads.some(n => row[to].sets.has(n))) to++
    const by = row[to]
    if (!by?.reads.includes(name) || by.s[0] !== 'local.set' && !by.stores || loops(by.s)) continue
    // (moved, it keeps what it reads till there: more than one such value takes more registers than its own. The 72
    // loads of a sum of 36 products in lanes of a word all waited for its reader)
    if (to > i + 1 && new Set(r.reads.filter(n => own.has(n) && sets.get(n) && !row.some((x, k) => k >= to && x.reads.includes(n)))).size > 1) { stays.add(name); continue }
    let done = false
    const put = (n) => { for (let k = 1; k < n.length && !done; k++) if (isArr(n[k])) { if (n[k][0] === 'local.get' && n[k][1] === name) { n[k] = r.s[2]; done = true } else put(n[k]) } }
    put(by.s)
    row[to] = facts(by.s)
    row.splice(i, 1)
  }
  // A value that stays takes the name of one of its type read out, as a sum's does in the source: one written and read
  // once the optimizer after this would write where it is read
  const named = new Map(), free = [], last = new Map()
  if (stays.size) row.forEach((r, k) => { for (const x of r.reads) if (stays.has(x)) last.set(x, k) })
  const rename = (n) => { if (isArr(n)) { if (named.has(n[1]) && (n[0] === 'local.get' || n[0] === 'local.set')) n[1] = named.get(n[1]); n.forEach(rename) } }
  if (stays.size) row.forEach((r, k) => {
    for (const x of new Set(r.reads)) if (last.get(x) === k) free.push(named.get(x) ?? x)
    const at = r.s[0] === 'local.set' && stays.has(r.s[1]) ? free.findIndex(x => own.get(x) === own.get(r.s[1])) : -1
    if (at >= 0) named.set(r.s[1], free.splice(at, 1)[0])
    rename(r.s)
  })
  list.splice(0, list.length, ...row.map(r => r.s))
}

// `to` written for the arm `from`: as rare as it was
const as = (from, to) => { if (rare.has(from)) rare.add(to); return from[0] === 'loop' ? looped(from, to) : to }
/** A list with every group of statements in it opened. */
const spliced = (list) => {
  const out = []
  for (const s of list) {
    if (isArr(s) && s[0] === '__seq__') out.push(...spliced(s.slice(1)))
    else out.push(isArr(s) && (s[0] === 'if' || s[0] === 'then' || s[0] === 'else' || s[0] === 'block' || s[0] === 'loop') ? as(s, [s[0], ...spliced(s.slice(1))]) : s)
  }
  return out
}

const goes = (n) => isArr(n) && (n[0] === 'br' || n[0] === 'br_if' || n.some(goes))
/** The truncations of `list` each at its first reader, those that meet there under one test. */
function batched(list, truncs) {
  const out = [], open = []
  const reads = (n) => isArr(n) && (n[0] === 'local.get' ? open.some(t => t.to === n[1]) : n.some(reads))
  const close = () => {
    if (!open.length) return
    const slow = ['then', ...open.map(t => ['local.set', t.to, t.slow])]
    rare.add(slow)
    out.push(...open.map(t => ['local.set', t.to, t.fast]), ['if', ['v128.any_true', open.map(t => t.ends).reduce((a, b) => ['v128.or', a, b])], slow])
    open.length = 0
  }
  for (const s of list) {
    const t = truncs.get(s)
    // (a way out of a loop may lead to a reader)
    if (reads(t ? [t.fast] : s) || goes(s)) close()
    if (t) { open.push(t); continue }
    if (isArr(s) && (s[0] === 'block' || s[0] === 'loop')) { out.push(as(s, [s[0], ...batched(s.slice(1), truncs)])); continue }
    out.push(isArr(s) && s[0] === 'if' ? s.map(c => isArr(c) && (c[0] === 'then' || c[0] === 'else') ? as(c, [c[0], ...batched(c.slice(1), truncs)]) : c) : s)
  }
  close()
  return out
}

// ---- The map ----

const NONE = new Set()

/** What the locals `carried` from pass to pass are computed by, register arithmetic alone: `{ names,
 *  list, from }`, every local of it, its statements in order and the statement of the loop each stands
 *  for. Null where it reads memory. */
function serialOf(list, carried, at) {
  const names = new Set(carried), { sets, moves } = at
  let ok = true
  const need = (n) => {
    if (!isArr(n) || !ok) return
    if (n[0] === 'local.get') { if (sets.has(n[1]) && !moves(n[1]) && !names.has(n[1])) { names.add(n[1]); grew = true } return }
    if (n[0] !== 'then' && n[0] !== 'else' && n[0] !== 'result' && !at.registers([n[0]])) { ok = false; return }
    for (let i = 1; i < n.length; i++) need(n[i])
  }
  let grew = true, from = null
  const take = (list) => {
    const out = []
    for (const s of list) {
      if (!isArr(s)) continue
      if (s[0] === 'local.set' && names.has(s[1])) { need(s[2]); from.set(s, s); out.push(s) }
      else if (s[0] === 'if') {
        const arms = s.slice(2).map(a => [a[0], ...take(a.slice(1))])
        if (arms.some(a => a.length > 1)) { need(s[1]); const own = ['if', s[1], ...arms]; from.set(own, s); out.push(own) }
      }
    }
    return out
  }
  let kept = null
  while (grew && ok) { grew = false; from = new Map(); kept = take(list) }
  return ok ? { carried, names, list: kept, from } : null
}

/**
 * What of a pass runs pass by pass past its lanes, in the loop's own order: `{ list, tail }`, the pass and those of its
 * statements, or null where that leaves the lanes nothing. `lost`, those that store at a place of each pass's own; what
 * sets a local of `names`, which a pass leaves to the next; what reads what these set, or sets it too; and, of the arrays
 * they touch, every access the lanes would take past a store. (Two names may be one array: the test the strips open by
 * answers for those, alias.js.) What such a statement computes of the lanes' values alone is a statement ahead of it.
 */
function tailOf(list, lost, names, { defs, moves, sets, registers }, types, typeOf, fresh) {
  const tail = new Set(lost), own = new Set(names), look = (n) => n[0] === 'local.get' && defs.has(n[1]) ? { e: defs.get(n[1]), look } : undefined
  const facts = list.filter(isArr).map((s, i) => {
    const f = { s, i, reads: new Set(), sets: new Set(), at: [] }
    walkAst(s, { enter: n => {
      if (n[0] === 'local.get') f.reads.add(n[1])
      else if (n[0] === 'local.set' || n[0] === 'local.tee') f.sets.add(n[1])
      else if (LOAD_OPS[n[0]] || STORE_OPS[n[0]]) {
        let k = 1, off = 0
        for (; typeof n[k] === 'string'; k++) if (n[k].startsWith('offset=')) off = +n[k].slice(7)
        const form = index(n[k], look), terms = [...form.terms.values()], fixed = terms.filter(t => t.scale === 1 && !(t.node[0] === 'local.get' && (moves(t.node[1]) || sets.has(t.node[1]))) && (t.node[0] === 'local.get' || t.node[0] === 'global.get'))
        // (an address that steps with a counter by what no pass changes: an element of each pass's own)
        const steps = terms.every(t => t.node[0] === 'global.get' || t.node[0] === 'local.get' && !sets.has(t.node[1])) && terms.some(t => t.node[0] === 'local.get' && moves(t.node[1]))
        f.at.push({ n, store: !!STORE_OPS[n[0]], root: fixed.length ? fixed.map(t => nodeKey(t.node)).sort().join() : null, form, off, steps })
      }
    } })
    return f
  })
  const same = (a, b) => { const d = difference(a.form, b.form); return a.steps && b.steps && !d.terms.size && d.k + a.off - b.off === 0 }
  // whether the access `a` of a statement ahead of the lanes' end may meet `b`, of one past it
  const meets = (a, b, before) => (a.store || b.store) && (a.root == null || b.root == null || a.root === b.root) && !(before && same(a, b))
  for (let grew = true; grew;) {
    grew = false
    for (const f of facts) if (tail.has(f.s)) for (const x of f.sets) own.add(x)
    for (const f of facts) {
      if (tail.has(f.s)) continue
      if (![...f.reads, ...f.sets].some(x => own.has(x)) && !facts.some(g => tail.has(g.s) && g.at.some(b => f.at.some(a => meets(a, b, f.i < g.i))))) continue
      tail.add(f.s)
      grew = true
    }
  }
  if (!tail.size) return null
  const past = facts.filter(f => tail.has(f.s)), stores = past.flatMap(f => f.at.filter(a => a.store)), at = new Map(past.flatMap(f => f.at.map(a => [a.n, a])))
  // (`armed`: in an arm the pass may not take, where a load is under its test)
  const lanes = (n, armed) => !isArr(n) || (n[0] === 'local.get' ? !own.has(n[1])
    : LOAD_OPS[n[0]] ? !armed && !stores.some(b => meets(at.get(n), b, false)) && lanes(n[n.length - 1], armed)
    : (registers([n[0]]) || n[0] === 'call' && LANE_CALLED.has(n[1])) && n.every(c => lanes(c, armed)))
  const works = (n) => isArr(n) && (LOAD_OPS[n[0]] || n[0] === 'call' || /^(?:f64|f32)\.(?!const|convert|promote|demote)/.test(n[0]) || COMPARE.test(n[0]) && n.some(works) || n.some(works))
  const out = [], next = new Set()
  for (const s of list) {
    if (!tail.has(s)) { out.push(s); continue }
    const part = (n, armed) => {
      if (!isArr(n) || n[0] === 'local.get' || typeof n[0] !== 'string') return n
      if (n[0] === 'then' || n[0] === 'else') return as(n, n.map(c => part(c, true)))
      const T = n[0] === 'if' || n[0] === 'local.set' || STORE_OPS[n[0]] || n[0].endsWith('.const') || !works(n) || !lanes(n, armed) ? null : typeOf(n)
      if (!T || !SHAPE[T] || T === 'i64') { const own = n.map(c => part(c, armed)); return own.some((c, i) => c !== n[i]) ? as(n, hulled(n, own)) : n }
      const name = `$__lane${fresh.next++}`
      types.set(name, T)
      out.push(['local.set', name, n])
      return get(name)
    }
    const to = part(s, false)
    out.push(to)
    next.add(to)
  }
  return next.size < out.length ? { list: out, tail: next } : null
}
const LANE_CALLED = new Set(Object.keys(PPC_CALL2))

/** A local only ever set to one constant, each time under a condition: the constant, or null. */
function flagOf(list, name) {
  let c = null, ok = true
  const visit = (s, armed) => {
    if (!isArr(s)) return
    if (s[0] === 'local.set' && s[1] === name) {
      if (!armed || !isArr(s[2]) || !s[2][0].endsWith('.const') || (c && !nodeEqual(c, s[2]))) ok = false
      c ??= s[2]
      return
    }
    if (s[0] === 'if') for (const a of s.slice(2)) for (const x of a.slice(1)) visit(x, true)
  }
  for (const s of list) visit(s, false)
  return ok ? c : null
}
/** Whether every way through `list` sets `name`. */
const everyPass = (list, name) => list.some(s => isArr(s) && (s[0] === 'local.set' ? s[1] === name : s[0] === 'if' && [2, 3].every(k => isArr(s[k]) && everyPass(s[k], name))))
// (a limit no pass changes: an array's length is its bytes shifted)
const STEADY = new Set(['i32.add', 'i32.sub', 'i32.mul', 'i32.shl', 'i32.shr_u', 'i32.shr_s', 'i32.and'])
const steady = (n, writes) => isI32Const(n) || (isLocalGet(n) && !writes.has(n[1])) || (isArr(n) && n[0] === 'global.get')
  || (isArr(n) && n.length === 3 && STEADY.has(n[0]) && steady(n[1], writes) && steady(n[2], writes))

/** `(x + c) * k` as `x * k + c * k`, a shift up and a further constant alike: the passes of a strip, each a constant
 *  from the counter, share all of a value but its last add. */
const outward = (n) => {
  const [op, a, b] = n
  if (!isI32Const(b) || !isArr(a) || a[0] !== 'i32.add' || !isI32Const(a[2])) return n
  const c = constNum(a[2]), k = constNum(b)
  return op === 'i32.mul' ? ['i32.add', [op, a[1], b], i32(Math.imul(c, k))] : op === 'i32.shl' ? ['i32.add', [op, a[1], b], i32(c << k)] : op === 'i32.add' ? [op, a[1], i32((c + k) | 0)] : n
}
const leaves = (n) => isArr(n) && (n[0] === 'if' || n[0] === 'call' || n.some(leaves))
const ofWords = (n) => isArr(n) && (n[0] === 'f64.convert_i32_s' || n[0] === 'f64.convert_i32_u' || n.some(ofWords))

const calls = (n) => isArr(n) && (n[0] === 'call' || n.some(calls))
/** The statements of a pass that set a local alike in every pass by a call that only reads (an array's block, found
 *  behind its forward word), and `bl` without them: they stand ahead of the strips, where a pass is known to run.
 *  None in a body that writes memory. */
const standing = (bl) => {
  const { body } = bl, set = (s) => isArr(s) && s[0] === 'local.set' && s.length === 3
  if (!body.some(s => set(s) && calls(s[2])) || body.some(s => hasSideEffect(s, READS))) return [[], bl]
  const count = new Map(), counters = [bl.incVar, ...(bl.ivs ?? []).map(k => k.name)], writes = new Set(bl.writes), ahead = []
  for (const s of body) walkAst(s, { enter: n => { if (n[0] === 'local.set' || n[0] === 'local.tee') count.set(n[1], (count.get(n[1]) ?? 0) + 1) } })
  const moves = (n) => isArr(n) && (n[0].startsWith('local.') && (writes.has(n[1]) || counters.includes(n[1])) || n.some(moves))
  for (const s of body) {
    if (!set(s) || count.get(s[1]) !== 1 || moves(s[2]) || laneAccess(body, s[1]) === 'read') continue
    ahead.push(s)
    writes.delete(s[1])
  }
  return ahead.length ? [ahead, { ...bl, body: body.filter(s => !ahead.includes(s)), writes }] : [[], bl]
}

/**
 * The lift of a loop whose passes are independent, the scaffold `bl` (scaffold.js), or null. What a
 * pass leaves in a local is its own, but for a flag (`if (…) found = 1`, landed past the strips) and
 * a value every pass sets, which the loop as written lands, the last pass left to it. `trips`: the most
 * passes an entry runs, where that is known. `starts(name)`: the constant a local holds as the loop is entered, or null.
 */
export function tryMap(loop, fnLocals, fresh, { pure = null, consts = null, singles = () => NONE, count = undefined, wide = false, trips = null, starts = () => null, shared = false } = {}) {
  if (!loop || loop.hasGlobalSet || !steady(loop.bound, loop.writes)) return null
  // (a local the loop writes with another and as it, read as that one)
  const twins = joined(loop), [ahead, bl] = standing(twins?.bl ?? loop)
  const types = new Map(fnLocals), from = new Map(), flat = flatten(bl.body.map(asCells), types, fresh, pure, from)
  if (!flat?.length) return null
  if (twins?.from.size) for (const [n, of] of from) from.set(n, of.map(e => twins.from.get(e) ?? e))
  const list = settled(flat, facts(localsOf(flat, bl), types, consts, count), from, bl.outsideReads)
  const own = { loop, bl, dear: false, twins: twins?.pairs ?? [], ahead, list, types, from, fresh, fnLocals, consts, singles, count, wide, trips, starts, moves: (name) => name === bl.incVar || !!bl.ivs?.some(k => k.name === name) }
  const nest = branches(list) ? nestOf(list, own.moves, types, fresh) : null
  if (hasLoop(list)) return nest ? lifted(own, nest) : refusedFor('nest')
  // (an element every pass folds into, held in a local through the strips)
  const cells = cellsOf(list, name => own.moves(name) || bl.writes.has(name), types, fresh, from, shared)
  if (cells) {
    const by = { ...own, bl: { ...bl, writes: new Set([...bl.writes, ...cells.names]) }, list: cells.list, ahead: [...ahead, ...cells.loads], past: cells.stores }, held = lifted(by, null)
    // (left in memory, the element costs the same strips a load and a store a pass)
    if (by.dear) return null
    if (held) return { ...held, held: cells.at, newLocalDecls: [...held.newLocalDecls, ...[...cells.names].map(name => ['local', name, types.get(name)])] }
  }
  return (nest?.forks.size ? lifted(own, nest) : null) ?? lifted(own, null)
}
/** The one strip of the pass `list` of a loop of `m` passes over the local `lane`, a line of statements read as one
 *  (abreast.js): its statements and the locals they take, or null. */
export function lineOf(list, m, lane, types, fresh, { consts, singles, takes }) {
  const bl = { incVar: lane, ivs: [], body: list, writes: setsIn(['then', ...list]) }, nest = nestOf(list, name => name === lane, types, fresh)
  const at = nest && placesOf(list, localsOf(list, bl, nest.shared), bl, nest)
  if (!at || at.lost) return null
  const s = strip(m, list, at, facts(at, types, consts, () => ({ name: lane, lo: 0, hi: m - 1 })), bl, types, fresh, consts, singles, new Map(), null, null, false, nest, new Map(), { takes })
  return !s || s.opened || s.over || s.swept.length || s.exactly.size ? null : { body: [...s.init, ...s.body, ...s.land].map(n => atStart(n, lane)), decls: s.decls }
}
/** `n` where the word `name` is zero. */
const atStart = (n, name) => {
  if (!isArr(n)) return n
  if (isLocalGet(n, name)) return i32(0)
  const to = n.map(c => atStart(c, name)), none = (c) => isI32Const(c) && constNum(c) === 0
  if (to.every((c, i) => c === n[i])) return n
  if (n[0] === 'i32.mul' && (none(to[1]) || none(to[2]))) return i32(0)
  if (n[0] === 'i32.add') { if (none(to[2])) return to[1]; if (none(to[1])) return to[2] }
  if (n[0] === 'i32x4.splat' && none(to[1])) return zero()
  if (n[0] === 'i32x4.add') { const z = (c) => c[0] === 'v128.const' && nodeEqual(c, zero()); if (z(to[2])) return to[1]; if (z(to[1])) return to[2] }
  return as(n, hulled(n, to))
}
// A Number that a word holds whole
const fixed = (n) => ['i32.and', ['f64.eq', n, ['f64.trunc', cloneNode(n)]], ['f64.le', ['f64.abs', cloneNode(n)], ['f64.const', 2 ** 52]]]
/** What the strips `s` open by, added to `tests`: memory holds each place swept at every pass left to `cap`, a pass's
 *  step to either side of it, and a Number an address adds is whole. `atEntry(n)`: `n` as it is there. */
const opens = (s, at, bl, cap, atEntry, tests = []) => {
  const test = (t) => { if (!tests.some(o => nodeEqual(o, t))) tests.push(t) }
  for (const { at, off, c, lane } of s.swept) {
    const down = bl.dir === -1, room = Math.max(Math.abs(c), BYTES[lane]), long = (n) => ['i64.const', n]
    const first = ['i64.extend_i32_u', atEntry(at)], last = !c ? first
      : ['i64.add', first, ['i64.mul', ['i64.sub', ['i64.sub', ['i64.extend_i32_s', cap], ['i64.extend_i32_s', get(bl.incVar)]], long(down ? 0 : 1)], long(c)]]
    const [low, high] = c < 0 !== down ? [last, first] : [first, last]
    test(['i32.and', ['i64.ge_s', cloneNode(low), long(room)], ['i64.le_s', cloneNode(high), ['i64.sub', ['i64.shl', ['i64.extend_i32_u', ['memory.size']], long(16)], long(off + room)]]])
  }
  for (const { whole } of at.places.values()) for (const n of whole ?? []) test(fixed(atEntry(n)))
  return tests
}
/** The lift tryMap returns of its flat pass, what its passes share told by `nest`, `tail` run pass by pass past the lanes (tailOf). */
function lifted(own, nest, tail = NONE) {
  const { loop, bl, twins, ahead, past: after = [], list: pass, types, from, fresh, fnLocals, consts, singles, count, wide, trips, starts, moves } = own
  const list = tail.size ? pass.filter(s => !tail.has(s)) : pass, shared = nest?.shared ?? NONE, at = placesOf(list, localsOf(list, bl, shared), bl, nest)
  if (!at) return null
  // The lift with more of the pass past the lanes: the statements `more`, what sets the locals `names`
  const past = (more, names) => {
    if (nest || !more.size && ![...names].length) return null
    const locals = localsOf(pass, bl), to = tailOf(pass, [...tail, ...more], names, locals, types, facts(locals, types, consts, count).typeOf, fresh)
    return to && to.tail.size > tail.size ? lifted({ ...own, list: to.list, chained: own.chained || [...names].length > 0 }, null, to.tail) : null
  }
  if (at.lost) return past(at.lost, NONE)
  if (nest && strays(nest, at.places)) return null
  at.tail = tail
  const flags = new Map(), tails = new Set(), carried = new Set()
  for (const name of at.sets.keys()) {
    // (one every pass sets alike holds past the strips what the last pass left)
    if (!bl.writes.has(name) || shared.has(name) && !nest?.stale.has(name) && laneAccess(list, name, null) === 'write') continue
    const access = laneAccess(pass, name, bl.outsideReads)
    if (access === 'read') { carried.add(name); continue }
    if (access !== 'liveout') continue
    const c = flagOf(list, name)
    if (c) flags.set(name, c)
    else if (everyPass(list, name)) tails.add(name)
    else return past(NONE, [name])
  }
  // (a local the lanes set in some passes and a statement past them reads in all)
  if (tail.size && carried.size) {
    const read = [...carried].filter(name => [...tail].some(s => laneAccess([s], name, null)))
    if (read.length) return past(NONE, read)
  }
  const folding = carried.size && !nest ? foldsOf(list, carried, types, bl.outsideReads) : null, { folds } = folding ?? { folds: new Map() }
  for (const [name, fold] of folds) {
    carried.delete(name)
    fold.start = starts(name)
  }
  const serial = carried.size ? serialOf(list, carried, at) : null
  const stuck = carried.size > 0 && (!serial || !!nest)
  const stores = [...at.places.values()].some(p => p.store)
  if (!stores && !flags.size && !folds.size && !tail.size) return null
  // (a pass that reads neither an element nor the counter is every other pass: the loop as written adds one value)
  const counts = (n) => isArr(n) && (n[0] === 'local.get' && (n[1] === bl.incVar || !!bl.ivs?.some(k => k.name === n[1])) || n.some(counts))
  if (!at.places.size && !list.some(counts)) return null
  // (a Number's sum or product: its terms in lanes and added in the loop's order, or added in lanes under relaxed floats)
  const rounds = [...folds.values()].some(f => f.type[0] === 'f' && (f.op === 'add' || f.op === 'mul')), orders = !rounds ? [false] : vecState.relaxF32 ? [false, true] : [true]
  const worthOf = (s) => s.turned ? REORDER : 1
  // The strips worth making: as many passes as the narrowest element fills a vector with, or the words
  // doubles are made of (`(i * 37 + 11) % 256` into doubles: one vector of words, two of doubles), or fewer.
  // (Not where a call or an arm is run: the doubles held over it are twice as many.)
  const widths = [...at.places.values()].map(p => BYTES[p.lane]), most = 16 / Math.min(list.some(ofWords) && !list.some(leaves) ? 4 : 8, ...widths)
  const ways = [{}], by = countersOf(bl)
  if (tail.size) {
    ways.push({ apart: true })
    // (a condition the lanes hold: of no element read past them, nor of what the passes there set)
    const theirs = setsIn(['then', ...tail]), told = (n) => !isArr(n) || !LOAD_OPS[n[0]] && !(n[0] === 'local.get' && theirs.has(n[1])) && n.every(told)
    if ([...tail].every(s => s[0] === 'if' && !(s[3]?.length > 1) && !bounds(s[1], NONE) && told(s[1]))) {
      // (lanes that do nothing but ask may leave a strip to the loop as written)
      const asking = !stores && !folds.size && !flags.size && !tails.size && !serial && !ahead.length && !twins.length && !at.peel.left && !at.peel.right.length
      ways.push({ skip: asking ? ASIDE : true }, { skip: asking ? ASIDE : true, apart: true })
    }
  } else if ([...at.places.values()].some(p => p.kind === 'each')) { ways.push({ apart: true }); if (!stores && !flags.size && !serial && !nest) ways.push({ apart: true, stop: true }) }
  const short = trips != null && trips <= SHORT
  if (short) by.set(BRIEF, null)
  const plain = { m: 1, list: pass, at, nest, bl, F: facts(at, types, consts, count), flags, serial, folding: folds.size ? folding : null, orders, ways, spans: new Map() }
  // The strips of `N` passes of the form `own`: `m` lanes a pass
  const stripsOf = (N, { m, list: own, at, nest, bl, F, flags, serial, folding, orders, ways, spans } = plain) => {
    let best = null
    for (const inOrder of orders) for (const way of ways) {
      const how = inOrder ? { ...way, mirrored: false } : way
      const make = () => { spans.grew = false; return strip(N * m, own, at, F, bl, types, fresh, consts, singles, flags, serial, folding, inOrder, nest, spans, how) }
      // (a strip that first finds how far its inner loops take a word is made again by what it found)
      let s = make()
      if (spans.grew) s = make()
      // (every pass's work run one by one is the loop written out, no strip)
      if (!s || !hasLanes(s.body)) continue
      if (m > 1) s.body = s.body.map(n => atStart(n, bl.incVar))
      s.body = pairedProducts(s.body)
      const cost = stripCost(s.body, N, by) * worthOf(s) * (how.stop ? ONE_TEST : 1)
      if (!best || cost < best.cost) best = { N, s, cost, aside: way.skip === ASIDE }
    }
    if (best && short) best.cost = runCost(pass, best.s.body, N, [...best.s.init, ...best.s.land], trips, by) * worthOf(best.s)
    return best
  }
  // (every element read back to front, and nothing but folds that take them in any order)
  if (!stores && !serial && !tail.size && [...at.places.values()].every(p => p.kind === 'back' || p.kind === 'still') && [...at.places.values()].some(p => p.kind === 'back')) ways[0].mirrored = true
  // (the element a strip reads and stores again, and the test it stands behind, are an entry's cost: lighter alone does not pay it)
  const paysOff = ({ N, s, cost, aside }) => (s.ordered && !after.length ? isLighter : tail.size ? isWorthTail : isProfitable)(pass, s.body, N, by, worthOf(s), aside) && (!short || isWorthRun(pass, cost, by))
  const gathers = [...at.places.values()].some(p => p.kind === 'each')
  let best = null
  const tried = new Map()
  if (!stuck) for (let N = 2, last = Math.min(trips ?? 16, folds.size && wide ? Math.max(most, Math.min(16, 4 * most)) : nest && wide ? 2 * most : most); N <= last; N *= 2) {
    const one = stripsOf(N)
    // (a core with more units than the model's waits for a float's own chain sooner: more accumulators at the same cost.
    // Not beside gathers, whose loads fill the units that read)
    if (one && (!best || one.cost < best.cost * (short || !folds.size || !wide ? 1 : rounds && !gathers ? 0.98 : 0.95))) best = one
    if (one) tried.set(N, one)
    if (!best && !folds.size) break
  }
  // A pass of copies side by side: strips of one of them, where those cost less, of several passes or, where what the
  // copies share is each pass's own, of one
  const beside = (alone) => {
    const lane = `$__lane${fresh.next++}`, copies = rerolled(list, at, types, bl.incVar, lane, alone)
    if (!copies || alone && [...flags.keys(), ...tails, ...carried, ...folds.keys()].some(name => copies.copy.has(name))) return false
    types.set(lane, 'i32')
    by.set(lane, 1)
    const { m, list: one } = copies, own = { ...bl, incVar: lane, ivs: [] }, nest = nestOf(one, name => name === lane, types, fresh)
    const places = nest && placesOf(one, localsOf(one, own, nest.shared), own, nest)
    if (!places || places.lost || places.peel.left) return false
    for (const [n, p] of places.places) p.as = copies.of.get(n) ?? p
    const form = { m, list: one, at: places, nest, bl: own, F: facts(places, types, consts, count), flags: new Map(), serial: null, folding: null, orders: [false], ways: [{}], spans: new Map() }
    for (let N = 1; N * m <= most && N <= (alone ? 1 : trips ?? N); N *= 2) { const s = stripsOf(N, form); if (s && (!best || s.cost < best.cost)) best = { ...s, shared: nest.shared } }
    return true
  }
  if (bl.dir !== -1 && stores && !tail.size && !(!folds.size && !flags.size && !tails.size && !carried.size && beside(false))) beside(true)
  if (!best) return stuck ? past(NONE, carried) ?? refusedFor('carried') : null
  // (a local carried from pass to pass past the lanes is what they gain too little over)
  if (!paysOff(best)) { own.dear = true; return refusedFor(own.chained ? 'carried' : 'cost', true) }

  const iv = bl.incVar, ivs = bl.ivs ?? [], { peel } = at
  const cap = peel.right.reduce((acc, b) => ['select', cloneNode(b), acc, ['i32.lt_s', cloneNode(b), cloneNode(acc)]], cloneNode(bl.bound))
  // A word's sum in a Number's place is the loop's where each of the loop's is exact: the Number whole, and within
  // 2^53 through the walk. Elsewhere, and where an accumulator starts at what no pass gave, the strips run only where they hold.
  const exact = ([{ name }, most]) => ['i32.and', ['f64.eq', get(name), ['f64.trunc', get(name)]],
    ['f64.le', ['f64.abs', get(name)], ['f64.sub', ['f64.const', 2 ** 53], ['f64.mul', ['f64.const', most],
      ['f64.add', ['f64.const', 1], ['f64.abs', ['f64.sub', ['f64.convert_i32_s', cloneNode(bl.bound)], ['f64.convert_i32_s', get(iv)]]]]]]]]
  const atEntry = (n) => { const d = isLocalGet(n) && ahead.find(s => s[1] === n[1]); return d ? atEntry(d[2]) : isArr(n) ? n.map(atEntry) : n }
  const decls = [], widen = []
  const run = ({ N, s, aside }) => {
    const id = fresh.next++, limit = `$__simd_bound${id}`
    walkAst(['body', ...s.body], { enter: n => { if (n[0] === 'br_if' && n[1] === STOP) n[1] = `$__simd_brk${id}` } })
    const strip = simdLoop(id, iv, limit, [...s.body,
      ...ivs.map(({ name, step }) => ['local.set', name, ['i32.add', get(name), laneStep(step, N)]]),
      ['local.set', iv, ['i32.add', get(iv), i32(N)]]], bl.dir)
    decls.push(['local', limit, 'i32'], ...s.decls)
    const strips = [...ahead.map(cloneNode), ...s.init, strip, ...s.land, ...after.map(cloneNode), ...twins.map(([b, a]) => ['local.set', b, get(a)])], tests = [...s.exactly].map(exact)
    for (const [b, a] of twins) if (starts(a) == null || !Object.is(starts(a), starts(b))) tests.push(sameBits(types.get(a), get(a), get(b)))
    opens(s, at, bl, cap, atEntry, tests)
    if (aside) {
      const from = `$__from${id}`, turns = inTurns(loop, id, N, limit, [['local.set', from, get(iv)], ...strips], { aside: ['i32.eq', get(iv), get(from)] })
      decls.push(['local', from, 'i32'], ...turns.decls)
      widen.push(turns.leave)
      return [['local.set', limit, simdBound(iv, cap, N, s.over ? 1 : 0, bl.dir)], ...shutWhere(tests, limit, loop), ...turns.rounds]
    }
    return [['local.set', limit, simdBound(iv, cap, N, tails.size || s.over ? 1 : 0, bl.dir)],
      ...ahead.length || s.opened || s.settles || tests.length || (wide && s.land.length) ? [['if', tests.reduce((a, b) => ['i32.and', a, b], stripOpen(iv, limit, bl.dir, N)), ['then', ...strips]]] : strips]
  }
  // What a wide strip leaves of a row, and a short row whole, in strips a quarter as wide, where that is worth
  // accumulators of their own
  const rest = folds.size && wide && !short && best.N > 4 ? tried.get(best.N / 4) : null
  const strips = [...run(best), ...rest && paysOff(rest) && (best.N - rest.N) / 2 * saving(pass, rest.s.body, rest.N, by) > APART ? run(rest) : []]
  // (the pass at the row's near end, whose own neighbour is the far one, runs as written)
  const first = peel.left ? [['if', ['i32.lt_s', get(iv), cloneNode(bl.bound)], ['then', ...loop.body.map(cloneNode), ...bl.loopNode.slice(bl.incIdx, bl.endIdx).map(cloneNode)]]] : []
  const late = new Set(), gone = new Set()
  for (const s of tail) walkAst(s, { enter: n => { if (LOAD_OPS[n[0]] || STORE_OPS[n[0]]) for (const own of from.get(n) ?? []) late.add(own); else if (n[0] === 'local.set') gone.add(n[1]) } })
  for (const name of new Set([...serial?.names ?? NONE, ...gone, ...shared, ...best.shared ?? NONE])) if (!fnLocals.has(name)) decls.push(['local', name, types.get(name)])
  const wrapper = ['block', ...bl.preamble.map(cloneNode), ...first, ...strips, ...best.aside ? [] : [bl.blockNode]]
  const sites = new Map()
  for (const [n, p] of at.places) for (const own of from.get(n)) sites.set(own, p.site)
  return { sites, late, moving: at.moving, nest: !!nest, wrapper, newLocalDecls: decls, landed: new Set([...ahead.map(s => s[1]), ...twins.map(t => t[0]), ...gone, ...flags.keys(), ...tails, ...shared, ...best.shared ?? NONE, ...serial ? serial.names : NONE]), reductions: new Set(folds.keys()), reordered: best.s.turned, inductions: ivs.map(k => k.name), ...widen.length ? { widen } : {} }
}

/**
 * The lift of a loop whose passes do nothing but where what they read says so (idle.js), or null: strips that ask, the
 * loop as written from the first pass that acts to the end of its strip, and the strips again.
 */
export function tryIdle(loop, fnLocals, fresh, { pure = null, consts = null, singles = () => NONE, count = undefined, trips = null, outside = NONE } = {}) {
  const global = (n) => isArr(n) && (n[0] === 'global.get' || n.some(global))
  if (!loop || !steady(loop.bound, loop.writes) || global(loop.bound) || readExit(loop.loopNode[2], null)?.tee) return null
  const hit = `$__hit${fresh.next++}`, types = new Map(fnLocals).set(hit, 'i32'), iv = loop.incVar, ivs = loop.ivs ?? [], down = loop.dir === -1, by = countersOf(loop)
  let best = null, marked = false
  const ask = (first) => {
    const asking = askingOf(loop.body, hit, outside, pure, first)
    if (!asking) return false
    if (!marked) { marked = true; partings(loop.body) }
    const writes = new Set(), from = new Map()
    for (const s of asking.list) collectWrites(s, writes)
    const bl = { ...loop, body: asking.list, writes, outsideReads: new Set([hit]) }, flat = flatten(bl.body.map(asCells), types, fresh, pure, from)
    const list = flat?.length ? settled(flat, facts(localsOf(flat, bl), types, consts, count), from, bl.outsideReads) : null, at = list && placesOf(list, localsOf(list, bl), bl, null)
    if (!at || at.lost || at.peel.left || at.peel.right.length || !flagOf(list, hit)) return asking.parts
    for (const name of at.sets.keys()) if (name !== hit && laneAccess(list, name, null) === 'read') return asking.parts
    if (!tells(list, at)) return asking.parts
    const kinds = [...at.places.values()], most = 16 / Math.min(8, ...kinds.map(p => BYTES[p.lane]))
    for (let N = 2; N <= Math.min(trips ?? 16, most); N *= 2) for (const apart of kinds.some(p => p.kind === 'each') ? [false, true] : [false]) {
      const s = strip(N, list, at, facts(at, types, consts, count), bl, types, fresh, consts, singles, new Map([[hit, i32(1)]]), null, null, false, null, new Map(), { apart, asks: hit })
      const cost = s && idleCost(loop.body, s.body, N, by, asking.works)
      if (cost && (!best || cost.mean < best.cost.mean)) best = { N, s, cost, at, bl, last: asking.last, works: asking.works }
    }
    return asking.parts
  }
  // (all of a condition, or its first part alone, where the rest costs more than what it tells apart)
  if (ask(false)) ask(true)
  if (!best) return null
  if (!best.cost.pays) return refusedFor('cost')
  const { N, s, at, bl, last, works } = best, id = fresh.next++, limit = `$__simd_bound${id}`, brk = `$__simd_brk${id}`
  walkAst(['body', ...s.body], { enter: n => { if (n[0] === 'br_if' && n[1] === STOP) n[1] = brk } })
  // (a strip ends at a pass of the loop or where they end, and the pass that acts is one of them: the counter stays in
  // the loop's range, which none reads off a mask's bits)
  const range = count?.(), counted = (n, past) => { if (range?.name === iv) n.numHull = { lo: range.lo - (past && down ? 1 : 0), hi: range.hi + (past && !down ? 1 : 0), int: true }; return n }
  const strips = simdLoop(id, iv, limit, [...s.body,
    ...ivs.map(({ name, step }) => ['local.set', name, ['i32.add', get(name), laneStep(step, N)]]),
    ['local.set', iv, down ? ['i32.add', get(iv), i32(N)] : counted(['i32.add', get(iv), i32(N)], true)]], loop.dir)
  const ahead = () => down ? ['i32.add', ['i32.clz', get(s.bits)], i32(N - 32)] : ['i32.ctz', get(s.bits)]
  // (where a quarter of a strip's passes act, more of the next do)
  const turns = inTurns(loop, id, N, limit, [...s.init, strips], { aside: works ? ['i32.ge_u', ['i32.popcnt', get(s.bits)], i32(Math.ceil(N / 4))] : null, acting: s.acting,
    steps: [...ivs.map(({ name, step }) => ['local.set', name, ['i32.add', get(name), ['i32.mul', cloneNode(step), ahead()]]]), ['local.set', iv, counted([down ? 'i32.sub' : 'i32.add', get(iv), ahead()], false)]] })
  const wrapper = ['block', ...loop.preamble.map(cloneNode), ['local.set', limit, simdBound(iv, cloneNode(loop.bound), N, last ? 1 : 0, loop.dir)],
    ...shutWhere(opens(s, at, bl, cloneNode(loop.bound), n => n), limit, loop), ...turns.rounds]
  const all = new Set()
  collectWrites(loop.loopNode, all)
  return { wrapper, newLocalDecls: [['local', limit, 'i32'], ...turns.decls, ...s.decls], landed: all, inductions: ivs.map(k => k.name), idle: true, widen: [turns.leave] }
}
/** What keeps the strips to `limit` from running where one of `tests` does not hold. */
const shutWhere = (tests, limit, loop) => tests.length ? [['if', ['i32.eqz', tests.reduce((a, b) => ['i32.and', a, b])], ['then', ['local.set', limit, shut({ dir: loop.dir ?? 1, iv: loop.incVar })]]]] : []
/**
 * The strips `strips` of `N` passes up to `limit` in turns with the loop as written: where they are left ahead of it,
 * `acting` runs, `steps` take the counters to the pass that acts, and the loop does the passes to the strip's end; then
 * the strips open again: `{ rounds, decls, leave }`. `aside`: where it holds the loop does more passes, each time over
 * (cost-model.js ASIDE), or null. `leave()` has the loop end there too: run where the lift is taken.
 */
function inTurns(loop, id, N, limit, strips, { aside, acting = [], steps = [] }) {
  const { incVar: iv, exit, bound } = loop, down = loop.dir === -1, stop = `$__stop${id}`, wide = `$__wide${id}`, again = `$__again${id}`
  const by = GROWS(N), passes = () => aside ? get(wide) : i32(N), end = () => [down ? 'i32.sub' : 'i32.add', get(iv), passes()]
  // (a loop up to its bound runs up to the nearer of the two in one test; any other ends at either, by two)
  const nearer = !down && exit.rel === '<' && !exit.shift
  const rounds = [...aside ? [['local.set', wide, i32(N)]] : [], ['loop', again, ...strips,
    ['local.set', stop, nearer ? cloneNode(bound) : [down ? 'i32.sub' : 'i32.add', get(iv), i32(-1)]],
    ['if', stripOpen(iv, limit, loop.dir, N), ['then', ...acting,
      ...aside ? [['local.set', wide, ['select', ['select', i32(ASIDE), ['i32.shl', get(wide), i32(by)], ['i32.ge_u', get(wide), i32(ASIDE >> by)]], i32(N), aside]]] : [],
      ['local.set', stop, nearer ? ['select', end(), cloneNode(bound), ['i32.gt_u', ['i32.sub', cloneNode(bound), get(iv)], passes()]] : end()],
      ...steps]],
    loop.blockNode, ['br_if', again, nearer ? ['i32.and', ['i32.eq', get(iv), get(stop)], ['i32.ne', get(stop), cloneNode(bound)]] : ['i32.eq', get(iv), get(stop)]]]]
  const leave = () => { const [op, out, c] = loop.loopNode[2]; loop.loopNode[2] = [op, out, nearer ? [c[0], [c[1][0], c[1][1], get(stop)]] : ['i32.or', c, ['i32.eq', get(iv), get(stop)]]] }
  return { rounds, decls: [stop, ...aside ? [wide] : []].map(name => ['local', name, 'i32']), leave }
}
/** Whether a condition of the pass `list` reads what changes from pass to pass: where none does each acts or none, and
 *  there is nothing to step over. */
const tells = (list, at) => {
  const seen = new Set(), turns = (n) => isArr(n) && (!!LOAD_OPS[n[0]] || (n[0] === 'local.get' ? at.moves(n[1]) || !seen.has(n[1]) && (seen.add(n[1]), !!at.sets.get(n[1])?.some(turns)) : n.some(turns)))
  const asks = (n) => isArr(n) && ((n[0] === 'if' || n[0] === 'br_if') && turns(n.find((c, i) => i && isArr(c) && c[0] !== 'result')) || n.some(asks))
  return list.some(asks)
}
/** The counters of the loop `bl`, each to its step, null where only the run knows it. */
const countersOf = (bl) => new Map([[bl.incVar, bl.dir ?? 1], ...(bl.ivs ?? []).map(k => [k.name, isI32Const(k.step) ? constNum(k.step) : null])])
