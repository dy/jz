/**
 * What the tests passed so far say of the values they read: the facts the numbering's walk settles
 * later tests by (optimize/numbering.js, SETTLED and CHECKED).
 *
 * A value is its number, and a number is made of others: `shape(v)` is `[op, a, b, c]` of its operands'
 * numbers, a constant `['const', low, high]`, or undefined where nothing says what makes it (a local at
 * entry, a load's bytes). A comparison is an `eq`, an `lt` or an `le`, its other answer the `eqz` of it.
 * A fact holds of a number wherever its test dominates; a number is a value, so no write ends a fact.
 * What is known is bits: which of a value's (`k`) and what they are (`v`), each two words, an f64 by the
 * bits of its box; or only that the value is not zero (`some`).
 *
 * A test's answer says as much of what the test is made of (`push`). `(b >> 32 & 0x7fff) == 23` gives bits
 * 32 to 46 of `b`, so a later test of them is settled in whatever spelling it reads them: masked before
 * the wrap or after it, the whole high word or the tag above. `a & b` that is not zero holds both parts, an
 * `a | b` that is zero fails both; an `if` of values that cannot be what it is on one way went the other,
 * and so where only its low word is known, and only not to be zero (an array's cell read as a value, `undefined`
 * for a hole, past the test that it is an address).
 * An f64 a comparison held of is no NaN, so no box: its tag is none.
 *
 * And a value's bits are read from what it is made of (`bits`), over the facts of each part. A question
 * reads so far and no further (`DEEP`, `FUEL`), and answers through registers: it allocates nothing.
 *
 * @module optimize/settled-tests
 */

const DEEP = 9, FUEL = 300
/** The comparisons a number is made by: a value of 0 or 1. */
export const COMPARES = new Set(['i32.eqz', 'i32.eq', 'i64.eq', 'f32.eq', 'f64.eq', 'i32.lt_s', 'i32.lt_u', 'i64.lt_s', 'i64.lt_u', 'f32.lt', 'f64.lt', 'f32.le', 'f64.le'])
// (the bitwise operations and the shifts: AND, OR, XOR; LEFT, RIGHT, SIGNED)
const AND = 1, OR = 2, XOR = 3, LEFT = 4, RIGHT = 5, SIGNED = 6
const BITWISE = new Map([['and', AND], ['or', OR], ['xor', XOR], ['shl', LEFT], ['shr_u', RIGHT], ['shr_s', SIGNED]].flatMap(([o, k]) => [['i32.' + o, k], ['i64.' + o, k]]))
// (an f64's exponent, and all but its sign, in its high word)
const EXP = 0x7ff00000, ABS = 0x7fffffff

/** The facts of one walk: `shape` reads a number, `name(op, a, b)` gives a shape's. */
export const facts = (shape, name) => {
  const held = new Map(), trail = []
  // the bits last read, known and what they are; a shift's two words; the steps left
  let k0 = 0, k1 = 0, v0 = 0, v1 = 0, s0 = 0, s1 = 0, fuel = 0
  const say = (a0, a1, b0, b1) => { k0 = a0 | 0; k1 = a1 | 0; v0 = a0 & b0; v1 = a1 & b1 }
  const constant = (v) => { const s = shape(v); return s && s[0] === 'const' ? s : null }
  // (bits known one that make a NaN: the exponent's and one of the fraction's)
  const isNaNs = (a0, a1) => (a1 & EXP) === EXP && (a0 | a1 & ~EXP & ABS) !== 0
  const single = (n) => n !== 0 && !(n & n - 1)
  // (the bits under the lowest one of `n`: a sum's low bits are known as far up as both its sides' are)
  const under = (n) => n ? (n & -n) - 1 | 0 : -1

  const shift = (how, wide, n, a0, a1, fill) => {
    if (!n) { s0 = a0; s1 = a1; return }
    if (how === LEFT) {
      const low = fill ? n >= 32 ? -1 : (1 << n) - 1 : 0
      if (wide && n >= 32) { s0 = low; s1 = a0 << n - 32 | (fill ? (1 << n - 32) - 1 : 0) }
      else { s0 = a0 << n | low; s1 = wide ? a1 << n | a0 >>> 32 - n : 0 }
      return
    }
    const top = how === SIGNED ? (wide ? a1 : a0) >> 31 : fill ? -1 : 0
    if (!wide) { s0 = a0 >>> n | top << 32 - n; s1 = 0 }
    else if (n > 32) { s0 = a1 >>> n - 32 | top << 64 - n; s1 = top }
    else if (n === 32) { s0 = a1; s1 = top }
    else { s0 = a0 >>> n | a1 << 32 - n; s1 = a1 >>> n | top << 32 - n }
  }

  // The bits known of `v`, in the registers: its facts over what makes it.
  const bits = (v, d) => {
    const s = d < DEEP && fuel-- > 0 ? shape(v) : undefined
    if (s) up(s, d + 1); else say(0, 0, 0, 0)
    const f = held.get(v)
    if (f) say(k0 | f.k0, k1 | f.k1, v0 | f.v0, v1 | f.v1)
  }
  const up = (s, d) => {
    const op = s[0], x = s[1], y = s[2]
    if (op === 'const') return say(-1, -1, x, y)
    if (op === 'i32.wrap_i64' || op === 'i64.extend_i32_u') { bits(x, d); return say(k0, -1, v0, 0) }
    if (op === 'i64.extend_i32_s') { bits(x, d); return say(k0, k0 >> 31, v0, v0 >> 31) }
    if (op === 'i64.reinterpret_f64' || op === 'f64.reinterpret_i64') return bits(x, d)
    if (COMPARES.has(op)) {
      const t = op === 'i32.eqz' ? truth(x, d) : op.endsWith('.eq') ? same(s, d) : before(s, d)
      return say(t == null ? -2 : -1, 0, (op === 'i32.eqz' ? t === false : t) ? 1 : 0, 0)
    }
    if (op === 'if') {
      const t = truth(x, d)
      if (t != null) return bits(t ? y : s[3], d)
      bits(y, d)
      const a0 = k0, a1 = k1, b0 = v0, b1 = v1
      bits(s[3], d)
      return say(a0 & k0 & ~(b0 ^ v0), a1 & k1 & ~(b1 ^ v1), v0, v1)
    }
    if (op === 'i32.add' || op === 'i32.sub') {
      bits(x, d)
      const a0 = k0, b0 = v0
      bits(y, d)
      return say(under(~(a0 & k0)), 0, op === 'i32.add' ? b0 + v0 : b0 - v0, 0)
    }
    const how = BITWISE.get(op)
    if (!how) return say(0, 0, 0, 0)
    if (how >= LEFT) {
      const c = constant(y), wide = op[1] === '6'
      if (!c) return say(0, 0, 0, 0)
      const n = c[1] & (wide ? 63 : 31)
      bits(x, d)
      shift(how, wide, n, k0, k1, true)
      const a0 = s0, a1 = s1
      shift(how, wide, n, v0, v1, false)
      return say(a0, a1, s0, s1)
    }
    bits(x, d)
    const a0 = k0, a1 = k1, b0 = v0, b1 = v1
    bits(y, d)
    if (how === AND) say(a0 & ~b0 | k0 & ~v0 | b0 & v0, a1 & ~b1 | k1 & ~v1 | b1 & v1, b0 & v0, b1 & v1)
    else if (how === OR) say(a0 & k0 | b0 | v0, a1 & k1 | b1 | v1, b0 | v0, b1 | v1)
    else say(a0 & k0, a1 & k1, b0 ^ v0, b1 ^ v1)
  }
  // Whether the word `v` is not zero: true, false, or null where nothing says.
  const truth = (v, d) => {
    bits(v, d)
    if (v0) return true
    if (k0 === -1) return false
    if (held.get(v)?.some) return true
    const s = d < DEEP && fuel > 0 ? shape(v) : undefined
    if (!s) return null
    if (s[0] === 'i32.or') return truth(s[1], d + 1) || truth(s[2], d + 1) || null
    if (s[0] !== 'if') return null
    const a = truth(s[2], d + 1)
    return a != null && a === truth(s[3], d + 1) ? a : null
  }
  // (the high bits an `eq` with the constant `c` gives: none of a word, all but the sign of a zero, which has two)
  const highOf = (op, c) => op === 'i32.eq' ? 0 : op === 'f64.eq' && !(c[1] | c[2] & ABS) ? ABS : -1
  // An `eq`'s answer: numbers that are one, bits that differ or are all known, a constant one side cannot be.
  const same = (s, d) => {
    const op = s[0], x = s[1], y = s[2], float = op === 'f64.eq', wide = op !== 'i32.eq'
    if (op === 'f32.eq') return null
    if (x === y && !float) return true
    bits(x, d)
    const a0 = k0, a1 = k1, b0 = v0, b1 = v1
    bits(y, d)
    if (float && (isNaNs(b0, b1) || isNaNs(v0, v1))) return false
    // (the two zeros are one number: a sign that differs tells two apart where either has another bit)
    if (a0 & k0 & (b0 ^ v0) || wide && a1 & k1 & (b1 ^ v1) & (float && !(b0 | v0 | (b1 | v1) & ABS) ? ABS : -1)) return false
    if ((a0 & k0) === -1 && (!wide || (a1 & k1) === -1)) return true
    const cy = constant(y), c = cy ?? constant(x), o = cy ? x : y
    if (!c) return null
    if (!float && !(c[1] | c[2]) && held.get(o)?.some) return false
    return push(o, -1, highOf(op, c), c[1], c[2], true, d) ? null : false
  }
  // An `lt`'s or an `le`'s: a value is not before itself; a word by the most and the least its bits leave it.
  const before = (s, d) => {
    if (s[1] === s[2]) return s[0].endsWith('.le') ? null : false
    if (s[0] !== 'i32.lt_u') return null
    bits(s[1], d)
    const least = v0 >>> 0, most = (v0 | ~k0) >>> 0
    bits(s[2], d)
    return most < v0 >>> 0 ? true : least >= (v0 | ~k0) >>> 0 ? false : null
  }

  const know = (v, m0, m1, w0, w1, some) => {
    const f = held.get(v)
    if (f && (f.k0 & m0) === m0 && (f.k1 & m1) === m1 && (f.some || !some)) return
    trail.push(v, f)
    held.set(v, f ? { k0: f.k0 | m0, k1: f.k1 | m1, v0: f.v0 | w0, v1: f.v1 | w1, some: f.some || some } : { k0: m0, k1: m1, v0: w0, v1: w1, some })
  }
  // The bits `m` of `v` are `w`, and what makes it is as that says: kept, or (`dry`) only asked. False where it cannot be.
  const push = (v, m0, m1, w0, w1, dry, d) => {
    if (!(m0 | m1) || d >= DEEP || fuel-- <= 0) return true
    w0 &= m0; w1 &= m1
    bits(v, d)
    if (k0 & m0 & (v0 ^ w0) || k1 & m1 & (v1 ^ w1)) return false
    const s = shape(v)
    if (s && s[0] === 'const') return true
    if (!dry) know(v, m0, m1, w0, w1, false)
    if (!s) return true
    const op = s[0], x = s[1], y = s[2], e = d + 1
    if (op === 'i32.wrap_i64' || op === 'i64.extend_i32_u' || op === 'i64.extend_i32_s') return push(x, m0, 0, w0, 0, dry, e)
    if (op === 'f64.reinterpret_i64') return push(x, m0, m1, w0, w1, dry, e)
    if (op === 'i64.reinterpret_f64') return !(isNaNs(w0, w1) && truth(name('f64.eq', x, x), e)) && push(x, m0, m1, w0, w1, dry, e)
    if (COMPARES.has(op)) { if (m0 & 1 && !dry) answer(s, (w0 & 1) === 1, e); return true }
    if (op === 'if') {
      const a = push(y, m0, m1, w0, w1, true, e), b = push(s[3], m0, m1, w0, w1, true, e)
      if (a && b) return true
      if (!a && !b || truth(x, e) === !a) return false
      if (!dry) note(x, a, e)
      return push(a ? y : s[3], m0, m1, w0, w1, dry, e)
    }
    if (op === 'i32.add' || op === 'i32.sub') {
      const cy = constant(y), c = cy ?? constant(x), low = under(~m0)
      if (!c) return true
      return push(cy ? x : y, low, 0, op === 'i32.add' ? w0 - c[1] : cy ? w0 + c[1] : c[1] - w0, 0, dry, e)
    }
    const how = BITWISE.get(op)
    if (!how) return true
    if (how >= LEFT) {
      const c = constant(y), wide = op[1] === '6', back = how === LEFT ? RIGHT : LEFT
      if (!c) return true
      const n = c[1] & (wide ? 63 : 31)
      shift(back, wide, n, m0, m1, false)
      const p0 = s0, p1 = s1
      shift(back, wide, n, w0, w1, false)
      return push(x, p0, p1, s0, s1, dry, e)
    }
    // (a part's bit is the whole's where the other part lets it through: a one of an `and`, a zero of an `or`)
    for (let i = 0; i < 2; i++) {
      const p = i ? y : x
      bits(i ? x : y, e)
      if (!(how === AND ? push(p, m0 & (w0 | v0), m1 & (w1 | v1), w0, w1, dry, e)
        : how === OR ? push(p, m0 & (~w0 | k0 & ~v0), m1 & (~w1 | k1 & ~v1), w0, w1, dry, e)
        : push(p, m0 & k0, m1 & k1, w0 ^ v0, w1 ^ v1, dry, e))) return false
    }
    return true
  }
  // The low word of `v` is not zero: of a choice one side of which has a zero there, the other was taken.
  const lowSet = (v, d) => {
    const s = d < DEEP && fuel-- > 0 ? shape(v) : undefined
    if (!s) return
    const op = s[0], e = d + 1
    if (op === 'i64.reinterpret_f64' || op === 'f64.reinterpret_i64') { lowSet(s[1], e); return }
    if (op === 'i64.extend_i32_u' || op === 'i64.extend_i32_s') { note(s[1], true, e); return }
    if (op !== 'if') return
    bits(s[2], e)
    if (k0 === -1 && !v0) { note(s[1], false, e); lowSet(s[3], e); return }
    bits(s[3], e)
    if (k0 === -1 && !v0) { note(s[1], true, e); lowSet(s[2], e) }
  }
  // The word `v` is not zero (`yes`), or is.
  const note = (v, yes, d) => {
    if (!yes) { push(v, -1, 0, 0, 0, false, d); return }
    bits(v, d)
    if (v0) return
    // (one bit left open is the one that is not zero: a comparison's, a mask's of one bit)
    const open = ~k0
    if (single(open)) { push(v, open, 0, open, 0, false, d); return }
    know(v, 0, 0, 0, 0, true)
    const s = d < DEEP ? shape(v) : undefined
    if (!s) return
    const op = s[0], x = s[1], y = s[2], e = d + 1
    if (op === 'i32.wrap_i64') lowSet(x, e)
    else if (op === 'i32.and') { note(x, true, e); note(y, true, e) }
    else if (op === 'i32.or') { if (truth(x, e) === false) note(y, true, e); else if (truth(y, e) === false) note(x, true, e) }
    else if (op === 'if') {
      if (truth(y, e) === false) { note(x, false, e); note(s[3], true, e) }
      else if (truth(s[3], e) === false) { note(x, true, e); note(y, true, e) }
    }
  }
  // What a comparison's answer says of its two sides.
  const answer = (s, yes, d) => {
    const op = s[0], x = s[1], y = s[2]
    if (op === 'i32.eqz') return note(x, !yes, d)
    const float = op[0] === 'f', cy = constant(y), c = cy ?? constant(x), o = cy ? x : y
    // (no side of a float comparison that holds is a NaN)
    if (float && yes) { const eq = op.slice(0, 3) + '.eq'; know(name(eq, x, x), -1, 0, 1, 0, false); know(name(eq, y, y), -1, 0, 1, 0, false) }
    if (op === 'i32.lt_u' && yes) {
      const z = cy ? Math.clz32(cy[1] - 1) : 0
      if (z) push(x, z > 31 ? -1 : ~(-1 >>> z), 0, 0, 0, false, d)
      return note(y, true, d)
    }
    if (!op.endsWith('.eq') || op === 'f32.eq') return
    if (x === y) { if (!yes) push(x, 0, EXP, 0, EXP, false, d); return }
    if (!c) return
    if (yes) { push(o, -1, highOf(op, c), c[1], c[2], false, d); return }
    if (float) return
    if (!(c[1] | c[2])) know(o, 0, 0, 0, 0, true)
    if (op !== 'i32.eq') return
    // (a word of one open bit is its other value)
    bits(o, d)
    if (single(~k0) && !((v0 ^ c[1]) & k0)) { const open = ~k0; push(o, open, 0, ~c[1], 0, false, d) }
  }
  const undo = (to) => { while (trail.length > to) { const f = trail.pop(), v = trail.pop(); if (f) held.set(v, f); else held.delete(v) } }
  const since = (from) => { const out = new Map(); for (let i = from; i < trail.length; i += 2) out.set(trail[i], held.get(trail[i])); return out }
  // (what two facts of one value agree on, or null)
  const some = (f) => f.some || (f.v0 | f.v1) !== 0
  const both = (f, g) => {
    const m0 = f.k0 & g.k0 & ~(f.v0 ^ g.v0), m1 = f.k1 & g.k1 & ~(f.v1 ^ g.v1), nz = some(f) && some(g)
    return m0 | m1 || nz ? { k0: m0, k1: m1, v0: f.v0 & m0, v1: f.v1 & m1, some: nz } : null
  }
  const keep = (v, f) => know(v, f.k0, f.k1, f.v0, f.v1, f.some)
  // (each label the walk is inside: where its facts start, and what every branch to its end so far knew)
  const ways = new Map()
  const leaves = (label) => {
    const w = ways.get(label)
    // (a branch by its depth names no block: nothing is known past any the walk is inside)
    if (typeof label !== 'string' || label[0] !== '$') { for (const o of ways.values()) o.said = new Map(); return }
    if (!w) return
    if (!w.said) { w.said = since(w.from); return }
    for (const [v, f] of w.said) { const g = held.get(v), h = g ? both(f, g) : null; if (h) w.said.set(v, h); else w.said.delete(v) }
  }
  return {
    /** The answer of the test `v`: true, false, or null where nothing settles it. */
    truth: (v) => { if (v == null) return null; fuel = FUEL; return truth(v, 0) },
    /** The word `v` is, where every bit of it is known, or null. */
    word: (v) => { if (v == null) return null; fuel = FUEL; bits(v, 0); return k0 === -1 ? v0 : null },
    /** Whether the word `v` has no bit but those of `mask`. */
    within: (v, mask) => { if (v == null) return false; fuel = FUEL; bits(v, 0); return (~mask & ~(k0 & ~v0)) === 0 },
    /** The test `v` held (`yes`) or failed: known until the walk undoes a mark set before. */
    note: (v, yes) => { if (v != null) { fuel = FUEL; note(v, yes, 0) } },
    mark: () => trail.length,
    undo,
    /** The facts since the mark `from`: number → fact. */
    since,
    /** Past the join of two ways, each its facts or null where it never gets there: the one's, or what both know. */
    join: (a, b) => {
      for (const [v, f] of a ?? b ?? new Map()) {
        const g = a && b ? b.get(v) : f, h = g && g !== f ? both(f, g) : g
        if (h) keep(v, h)
      }
    },
    /** Inside the block of `label`; a branch to its end, the test `v` holding on it; past its end (`falls`: its last
     *  statement gets there), where what each way there knows holds. */
    enter: (label) => { const w = { label, from: trail.length, said: null, outer: ways.get(label) }; ways.set(label, w); return w },
    leave: (label, v) => {
      const at = trail.length
      if (v != null) { fuel = FUEL; note(v, true, 0) }
      leaves(label)
      undo(at)
    },
    end: (w, falls) => {
      if (w.said) {
        if (falls) leaves(w.label)
        undo(w.from)
        for (const [v, f] of w.said) keep(v, f)
      }
      if (w.outer) ways.set(w.label, w.outer); else ways.delete(w.label)
    },
  }
}
