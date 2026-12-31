/**
 * `jz:regexp` – a pattern only the run knows: `new RegExp(text, flags)` of a text that is no constant of the program.
 *
 * A literal's matcher is code (module/regex.js). This one is read once a text into a list of steps, kept by its text and
 * flags, that `__re_find` walks, backtracking as ECMA-262 22.2.2 does. The methods over it are the ones over any pattern
 * held as a value (module/regex/held.js), which ask here for the next match and its captures.
 *
 * As a literal's, a pattern has no `\p{…}`, no set operation of `v`, no flag `d` and no group that changes the flags: it is
 * told so by a SyntaxError.
 *
 * @module std/regexp
 */
import { UPPER, FOLDED } from '../../module/regex/case.js'

export default `
// A step: its number, then what it takes. An offset is counted from the step.
const DONE = 0,     //
  CHAR = 1,         // back, character
  SET = 2,          // back, n, 128 bits of the characters below 128, n pairs of a range's ends
  SPLIT = 3,        // the way tried first, the other
  JUMP = 4,         // offset
  SAVE = 5,         // register
  START = 6,        // of each line?
  END = 7,          // of each line?
  WORD = 8,         // 1 where there is no boundary
  AGAIN = 9,        // back, ignoring case?, n groups: what one of them captured
  LOOK = 10,        // 1 where it must not match, its length and the steps, ending in DONE
  ZERO = 11,        // register
  LOOP = 12,        // register, least, most, lazy, the way out
  ENTER = 13,       // register, the first and past the last register of the captures within
  ROUND = 14,       // register, least, offset of the LOOP
  RUN = 15          // least, most of the one character's step that follows
const MANY = 2147483647, LAST = 0x10FFFF
// ahead of a pattern's steps: how many registers it has, whether it reads pairs, whether it is sticky, the character it
// begins with (-1 for any), whether it matches at the start alone, whether a word has the two letters folded into it, how
// many groups it captures
const HEAD = 7

// ── Reading a pattern ─────────────────────────────────────────────────────

let src = "", flags = "", at = 0, end = 0
let pairs = false, cased = false, lines = false, dotted = false, back = false
let groups = 0, total = 0, loops = 0, empty = false
let names = [], named = false

const wrong = (why) => { throw new SyntaxError("Invalid regular expression: /" + src + "/" + flags + ": " + why) }
const unit = (i) => i < end ? src.charCodeAt(i) : -1
const next = () => { const c = pairs ? src.codePointAt(at) : src.charCodeAt(at); at += c > 0xFFFF ? 2 : 1; return c }
const isDigit = (c) => c >= 48 && c <= 57
const hexOf = (c) => isDigit(c) ? c - 48 : (c | 32) >= 97 && (c | 32) <= 102 ? (c | 32) - 87 : -1

// The groups that capture, counted ahead: an escaped number names one of them or a character.
const countGroups = () => {
  total = 0; named = false
  let inside = false
  for (let i = 0; i < end; i++) {
    const c = unit(i)
    if (c === 92) i++
    else if (c === 91) inside = true
    else if (c === 93) inside = false
    else if (c === 40 && !inside) {
      if (unit(i + 1) !== 63) total++
      else if (unit(i + 2) === 60 && unit(i + 3) !== 61 && unit(i + 3) !== 33) { total++; named = true }
    }
  }
}

// ranges, the ends in pairs: in order and apart, and all but them
const settled = (ranges) => {
  const sorted = []
  for (let i = 0; i < ranges.length; i += 2) sorted.push([ranges[i], ranges[i + 1]])
  sorted.sort((a, b) => a[0] - b[0])
  const out = []
  for (let i = 0; i < sorted.length; i++) {
    const lo = sorted[i][0], hi = sorted[i][1], n = out.length
    if (n > 0 && lo <= out[n - 1] + 1) { if (hi > out[n - 1]) out[n - 1] = hi }
    else { out.push(lo); out.push(hi) }
  }
  return out
}
const without = (ranges) => {
  const inOrder = settled(ranges), out = []
  let from = 0
  for (let i = 0; i < inOrder.length; i += 2) {
    if (inOrder[i] > from) { out.push(from); out.push(inOrder[i] - 1) }
    from = inOrder[i + 1] + 1
  }
  if (from <= LAST) { out.push(from); out.push(LAST) }
  return out
}

const DIGITS = [48, 57], WORDS = [48, 57, 65, 90, 95, 95, 97, 122], TERMINATORS = [10, 10, 13, 13, 0x2028, 0x2029],
  SPACES = [9, 13, 32, 32, 160, 160, 0x1680, 0x1680, 0x2000, 0x200A, 0x2028, 0x2029, 0x202F, 0x202F, 0x205F, 0x205F, 0x3000, 0x3000, 0xFEFF, 0xFEFF]
const words = () => pairs && cased ? [...WORDS, 0x17F, 0x17F, 0x212A, 0x212A] : WORDS
// what \`\\d\`, \`\\w\`, \`\\s\` and their capitals stand for
const setNamed = (c) => {
  const set = (c | 32) === 100 ? DIGITS : (c | 32) === 119 ? words() : SPACES
  return c < 97 ? without(set) : set
}

// The letters that are one under \`i\` (module/regex/case.js, its tables): rows of a first and a last letter, the step
// between two, and what is added to each.
const UPPER = new Int32Array([${UPPER.join(',')}])
const FOLDED = new Int32Array([${FOLDED.join(',')}])
const joined = (rows, count, ranges, out, forms, second) => {
  for (let i = 0; i < count; i += 4)
    for (let x = rows[i]; x <= rows[i + 1]; x += rows[i + 2]) {
      const form = x + rows[i + 3], has = holds(ranges, x), hasForm = holds(ranges, form)
      if (!second) { if (has && !hasForm && !forms.has(form)) { forms.add(form); out.push(form); out.push(form) } }
      else if (!has && (hasForm || forms.has(form))) { out.push(x); out.push(x) }
    }
}
const holds = (ranges, c) => { for (let i = 0; i < ranges.length; i += 2) if (c >= ranges[i] && c <= ranges[i + 1]) return true; return false }
const everyCase = (ranges) => {
  const inOrder = settled(ranges), out = [...inOrder], forms = new Set()
  // (no letter past ASCII has an ASCII form but under \`u\`: the first row is ASCII's)
  const count = !pairs && inOrder.length > 0 && inOrder[inOrder.length - 1] < 128 ? 4 : UPPER.length
  joined(UPPER, count, inOrder, out, forms, false)
  if (pairs) joined(FOLDED, FOLDED.length, inOrder, out, forms, false)
  joined(UPPER, count, inOrder, out, forms, true)
  if (pairs) joined(FOLDED, FOLDED.length, inOrder, out, forms, true)
  return out
}

// The step of one character of \`ranges\`
const oneOf = (ranges) => {
  const set = settled(ranges)
  if (set.length === 2 && set[0] === set[1]) return [CHAR, back ? 1 : 0, set[0]]
  const step = [SET, back ? 1 : 0, set.length / 2, 0, 0, 0, 0]
  for (let i = 0; i < set.length; i += 2) for (let c = set[i]; c <= set[i + 1] && c < 128; c++) step[3 + (c >> 5)] |= 1 << (c & 31)
  for (let i = 0; i < set.length; i++) step.push(set[i])
  return step
}
const character = (c) => {
  empty = false
  if (!cased) return oneOf([c, c])
  if (pairs || c >= 128) return oneOf(everyCase([c, c]))
  return oneOf((c | 32) >= 97 && (c | 32) <= 122 ? [c, c, c ^ 32, c ^ 32] : [c, c])
}
const setStep = (ranges) => { empty = false; return oneOf(ranges) }
const isOne = (steps) => steps[0] === CHAR && steps.length === 3 || steps[0] === SET && steps.length === 7 + 2 * steps[2]

const alternatives = () => {
  const ways = [sequence()]
  let any = empty
  while (unit(at) === 124) { at++; ways.push(sequence()); any = any || empty }
  empty = any
  if (ways.length === 1) return ways[0]
  let left = -5
  for (let i = 0; i < ways.length; i++) left += ways[i].length + 5
  const out = []
  for (let i = 0; i < ways.length; i++) {
    const way = ways[i], last = i === ways.length - 1
    if (!last) { out.push(SPLIT); out.push(3); out.push(3 + way.length + 2) }
    for (let k = 0; k < way.length; k++) out.push(way[k])
    if (!last) { left -= way.length + 5; out.push(JUMP); out.push(2 + left) }
  }
  return out
}

const sequence = () => {
  const terms = []
  let all = true
  while (at < end && unit(at) !== 124 && unit(at) !== 41) { terms.push(term()); all = all && empty }
  empty = all
  if (terms.length === 1) return terms[0]
  const out = []
  for (let i = 0; i < terms.length; i++) { const t = terms[back ? terms.length - 1 - i : i]; for (let k = 0; k < t.length; k++) out.push(t[k]) }
  return out
}

// \`{2}\`, \`{2,}\`, \`{2,5}\` at \`i\`: where it ends, or -1
const countAt = (i) => {
  if (unit(i) !== 123 || !isDigit(unit(i + 1))) return -1
  i++
  while (isDigit(unit(i))) i++
  if (unit(i) === 44) { i++; while (isDigit(unit(i))) i++ }
  return unit(i) === 125 ? i + 1 : -1
}
const number = () => { let n = 0; while (isDigit(unit(at))) { n = Math.min(MANY, n * 10 + unit(at) - 48); at++ } return n }

const term = () => {
  const c = unit(at), before = groups
  let steps
  if (c === 94) { at++; empty = true; return [START, lines ? 1 : 0] }
  if (c === 36) { at++; empty = true; return [END, lines ? 1 : 0] }
  if (c === 40) {
    const kind = unit(at + 1) !== 63 ? 0 : unit(at + 2), behind = kind === 60 && (unit(at + 3) === 61 || unit(at + 3) === 33)
    steps = group()
    // (what looks ahead may be repeated but under \`u\`, what looks behind may not)
    if (behind || pairs && (kind === 61 || kind === 33)) { const c = unit(at); if (c === 42 || c === 43 || c === 63 || countAt(at) >= 0) wrong("Invalid quantifier"); return steps }
  }
  else if (c === 91) steps = setOf()
  else if (c === 46) { at++; steps = setStep(dotted ? [0, LAST] : without(TERMINATORS)) }
  else if (c === 92) {
    const e = unit(at + 1)
    if (e === 98 || e === 66) { at += 2; empty = true; return [WORD, e === 66 ? 1 : 0] }
    steps = escape()
  }
  else if (c === 42 || c === 43 || c === 63 || countAt(at) >= 0) wrong("Nothing to repeat")
  else if (pairs && (c === 123 || c === 125 || c === 93)) wrong("Lone quantifier brackets")
  else steps = character(next())
  return repeated(steps, before)
}

const repeated = (steps, before) => {
  const c = unit(at)
  let least = 1, most = 1
  if (c === 42) { at++; least = 0; most = MANY }
  else if (c === 43) { at++; most = MANY }
  else if (c === 63) { at++; least = 0 }
  else if (countAt(at) >= 0) {
    at++; least = number(); most = least
    if (unit(at) === 44) { at++; most = unit(at) === 125 ? MANY : number() }
    at++
    if (most < least) wrong("numbers out of order in {} quantifier")
  }
  else { if (pairs && c === 123) wrong("Incomplete quantifier"); return steps }
  const lazy = unit(at) === 63
  if (lazy) at++
  const f = unit(at)
  if (f === 42 || f === 43 || f === 63 || countAt(at) >= 0) wrong("Nothing to repeat")
  const maybe = empty, n = steps.length
  empty = maybe || least === 0
  if (most === 0) return []
  if (most === 1 && least === 1) return steps
  if (!lazy && !back && isOne(steps)) return [RUN, least, most, ...steps]
  if (before === groups && !maybe) {
    if (least === 0 && most === 1) return [SPLIT, lazy ? 3 + n : 3, lazy ? 3 : 3 + n, ...steps]
    if (least === 0 && most === MANY) return [SPLIT, lazy ? 5 + n : 3, lazy ? 3 : 5 + n, ...steps, JUMP, -3 - n]
    if (least === 1 && most === MANY) return [...steps, SPLIT, lazy ? 3 : -n, lazy ? -n : 3]
  }
  const r = 2 * (total + 1) + loops
  loops += 2
  return [ZERO, r, LOOP, r, least, most, lazy ? 1 : 0, 14 + n, ENTER, r, 2 * (before + 1), 2 * (groups + 1), ...steps, ROUND, r, least, -10 - n]
}

const group = () => {
  at++
  let look = 0, behind = false, id = 0
  if (unit(at) === 63) {
    const c = unit(at + 1), d = unit(at + 2)
    if (c === 58) at += 2
    else if (c === 61 || c === 33) { look = c; at += 2 }
    else if (c === 60 && (d === 61 || d === 33)) { look = d; behind = true; at += 3 }
    else if (c === 60) { at += 2; id = ++groups; nameGroup(id) }
    else wrong("Invalid group")
  }
  else id = ++groups
  const was = back
  if (look) back = behind
  const steps = alternatives()
  back = was
  if (unit(at) !== 41) wrong("Unterminated group")
  at++
  if (look) { empty = true; return [LOOK, look === 33 ? 1 : 0, 4 + steps.length, ...steps, DONE] }
  if (!id) return steps
  const from = [SAVE, back ? 2 * id + 1 : 2 * id], to = [SAVE, back ? 2 * id : 2 * id + 1]
  return [...from, ...steps, ...to]
}

const groupName = () => {
  const from = at
  while (at < end && unit(at) !== 62) {
    const c = unit(at), letter = (c | 32) >= 97 && (c | 32) <= 122 || c === 36 || c === 95 || c >= 128
    if (!letter && !(at > from && isDigit(c))) wrong("Invalid capture group name")
    at++
  }
  if (at === from || at >= end) wrong("Invalid capture group name")
  return src.slice(from, at++)
}
const nameGroup = (id) => {
  const name = groupName()
  if (names.includes(name)) wrong("Duplicate capture group name")
  while (names.length < id) names.push(undefined)
  names[id - 1] = name
}

// Digits that name no group: up to three of an octal code, or an 8 or a 9 itself (B.1.2 LegacyOctalEscapeSequence)
const octal = () => {
  if (unit(at) >= 56) { at++; return unit(at - 1) }
  let n = 0
  for (let i = 0; i < 3 && unit(at) >= 48 && unit(at) < 56 && n * 8 + unit(at) - 48 < 256; i++) { n = n * 8 + unit(at) - 48; at++ }
  return n
}
const hex = (n) => {
  let v = 0
  for (let i = 0; i < n; i++) { const d = hexOf(unit(at + i)); if (d < 0) return -1; v = v * 16 + d }
  at += n
  return v
}
// The character an escape stands for, past its backslash. \`inside\`: within a set.
const escaped = (inside) => {
  if (at >= end) wrong("\\\\ at end of pattern")
  const c = unit(at)
  if (c === 112 || c === 80) { if (pairs) wrong("\\\\p{…} is not supported: no table of Unicode's properties is there"); at++; return c }
  if (c >= 48 && c <= 57) {
    if (!pairs) return octal()
    if (c !== 48 || isDigit(unit(at + 1))) wrong("Invalid decimal escape")
    at++
    return 0
  }
  if (c === 110) { at++; return 10 }
  if (c === 114) { at++; return 13 }
  if (c === 116) { at++; return 9 }
  if (c === 118) { at++; return 11 }
  if (c === 102) { at++; return 12 }
  if (c === 99) {
    const l = unit(at + 1)
    if ((l | 32) >= 97 && (l | 32) <= 122 || inside && !pairs && (isDigit(l) || l === 95)) { at += 2; return l & 31 }
    if (pairs) wrong("Invalid Unicode escape")
    return 92   // (no letter: the backslash is itself, and a \`c\` follows)
  }
  if (c === 120) {
    at++
    const v = hex(2)
    if (v < 0 && pairs) wrong("Invalid escape")
    return v < 0 ? 120 : v
  }
  if (c === 117) {
    at++
    if (pairs && unit(at) === 123) {
      let v = 0, i = at + 1
      while (hexOf(unit(i)) >= 0) v = Math.min(LAST + 1, v * 16 + hexOf(unit(i++)))
      if (i === at + 1 || unit(i) !== 125 || v > LAST) wrong("Invalid Unicode escape")
      at = i + 1
      return v
    }
    const v = hex(4)
    if (v < 0) { if (pairs) wrong("Invalid Unicode escape"); return 117 }
    if (pairs && v >= 0xD800 && v < 0xDC00 && unit(at) === 92 && unit(at + 1) === 117) {
      const kept = at
      at += 2
      const low = hex(4)
      if (low >= 0xDC00 && low < 0xE000) return 0x10000 + (v - 0xD800) * 1024 + low - 0xDC00
      at = kept
    }
    return v
  }
  if (pairs && !(c >= 36 && c <= 47 && c !== 37 && c !== 38 && c !== 39 && c !== 44 && (c !== 45 || inside) || c === 63 || c >= 91 && c <= 94 || c >= 123 && c <= 125)) wrong("Invalid escape")
  return next()
}

const isSetName = (c) => (c | 32) === 100 || (c | 32) === 119 || (c | 32) === 115
const escape = () => {
  at++
  const c = unit(at)
  if (isSetName(c)) { at++; return setStep(cased ? everyCase(setNamed(c)) : setNamed(c)) }
  if (c >= 49 && c <= 57) {
    const kept = at, n = number()
    if (n <= total) return captured(n)
    if (pairs) wrong("Invalid escape")
    at = kept
  }
  if (c === 107 && (pairs || named)) {
    at++
    if (unit(at) !== 60) wrong("Invalid named reference")
    at++
    // (its group may stand after it: the number is put in its place when every group is read)
    refs.push(groupName())
    return captured(-refs.length)
  }
  return character(escaped(false))
}
let refs = []
const captured = (id) => { empty = true; return [AGAIN, back ? 1 : 0, cased ? 1 : 0, id] }

const setOf = () => {
  at++
  const none = unit(at) === 94
  if (none) at++
  let ranges = []
  while (at < end && unit(at) !== 93) {
    const from = member(ranges)
    if (unit(at) !== 45 || unit(at + 1) === 93 || at + 1 >= end) { if (from >= 0) ranges.push(from, from); continue }
    at++
    const to = member(ranges)
    if (from >= 0 && to >= 0) {
      if (to < from) wrong("Range out of order in character class")
      ranges.push(from, to)
      continue
    }
    if (pairs) wrong("Invalid character class")
    ranges.push(45, 45)
    if (from >= 0) ranges.push(from, from)
    if (to >= 0) ranges.push(to, to)
  }
  if (at >= end) wrong("Unterminated character class")
  at++
  if (cased) ranges = everyCase(ranges)
  return setStep(none ? without(ranges) : ranges)
}
// A character of a set; or -1, a set of its own having joined the ranges
const member = (ranges) => {
  const c = unit(at)
  if (c !== 92) {
    if (flags.includes("v") && (c === 91 || c < 128 && c === unit(at + 1) && c !== 94 && "&-!#$%*+,.:;<=>?@\`~".includes(src[at]))) wrong("a set of sets is not supported")
    if (flags.includes("v") && "(){}/-|".includes(src[at])) wrong("Invalid character in character class")
    return next()
  }
  at++
  const e = unit(at)
  if (isSetName(e)) { at++; const set = setNamed(e); for (let i = 0; i < set.length; i++) ranges.push(set[i]); return -1 }
  if (e === 98) { at++; return 8 }
  if (pairs && e === 45 || flags.includes("v") && e > 0 && "&!#%,:;<=>@\`~".includes(src[at])) { at++; return e }
  return escaped(true)
}

// ── Patterns read ─────────────────────────────────────────────────────────

// every pattern's steps, one after another, and where one begins by its flags and text
let steps = new Int32Array(1024), used = 0
const known = new Map(), namesOf = new Map()

// The text as a literal would write it (22.2.6.13.1 EscapeRegExpPattern)
const written = () => {
  let out = "", inside = false, from = 0
  for (let i = 0; i < end; i++) {
    const c = unit(i)
    if (c === 92) { i++; continue }
    if (c === 91) inside = true
    else if (c === 93) inside = false
    const as = c === 47 && !inside ? "\\\\/" : c === 10 ? "\\\\n" : c === 13 ? "\\\\r" : c === 0x2028 ? "\\\\u2028" : c === 0x2029 ? "\\\\u2029" : ""
    if (as !== "") { out += src.slice(from, i) + as; from = i + 1 }
  }
  return out + src.slice(from) || "(?:)"
}

const read = (text, given) => {
  src = text; flags = given; at = 0; end = text.length
  pairs = given.includes("u") || given.includes("v"); cased = given.includes("i"); lines = given.includes("m"); dotted = given.includes("s"); back = false
  groups = 0; loops = 0; names = []; refs = []
  countGroups()
  const body = alternatives()
  if (at < end) wrong("Unmatched ')'")
  for (let i = 0; i < refs.length; i++) if (!names.includes(refs[i])) wrong("Invalid named capture referenced")
  const base = used, n = body.length
  // the character it begins with, past where its first group does
  let first = 0
  while (body[first] === SAVE) first += 2
  if (body[first] === RUN && body[first + 1] > 0) first += 3
  while (used + HEAD + n + 5 > steps.length) { const more = new Int32Array(steps.length * 2); more.set(steps); steps = more }
  steps[base] = 2 * (total + 1) + loops
  steps[base + 1] = pairs ? 1 : 0
  steps[base + 2] = given.includes("y") ? 1 : 0
  steps[base + 3] = body[first] === CHAR && body[first + 2] < 0xD800 ? body[first + 2] : -1
  steps[base + 4] = body[0] === START && body[1] === 0 ? 1 : 0
  steps[base + 5] = pairs && cased ? 1 : 0
  steps[base + 6] = total
  const from = base + HEAD
  for (let i = 0; i < n; i++) steps[from + i] = body[i]
  steps[from + n] = DONE
  used = from + n + 1
  for (let i = 0; refs.length > 0 && i < n; i += sizeAt(from + i)) if (body[i] === AGAIN && body[i + 3] < 0) steps[from + i + 3] = names.indexOf(refs[-body[i + 3] - 1]) + 1
  return base
}
const SIZES = [1, 3, 0, 3, 2, 2, 2, 2, 2, 4, 3, 2, 6, 4, 4, 3]
const sizeAt = (p) => steps[p] === SET ? 7 + 2 * steps[p + 2] : SIZES[steps[p]]

/** \`new RegExp(pattern, flags)\` */
export let __re_new = (pattern, given) => {
  const isPattern = pattern instanceof RegExp
  const text = isPattern ? pattern.source : pattern === undefined ? "" : \`\${pattern}\`
  const asked = given !== undefined ? \`\${given}\` : isPattern ? pattern.flags : ""
  let sorted = ""
  for (let i = 0; i < 8; i++) if (asked.includes("dgimsuvy"[i])) sorted += "dgimsuvy"[i]
  if (sorted.length !== asked.length || sorted.includes("u") && sorted.includes("v")) throw new SyntaxError("Invalid flags supplied to RegExp constructor '" + asked + "'")
  if (sorted.includes("d")) throw new SyntaxError("Invalid regular expression: /" + text + "/" + sorted + ": the flag 'd' is not supported")
  const key = sorted + "/" + text
  let base = known.get(key)
  if (base === undefined) { base = read(text, sorted); known.set(key, base); if (names.length > 0) { while (names.length < total) names.push(undefined); namesOf.set(base, names) } }
  src = text; end = text.length
  const has = namesOf.get(base)
  const info = steps[base + 6] * 16 + (has === undefined ? 0 : 8) + steps[base + 1] * 4 + steps[base + 2] * 2 + (sorted.includes("g") ? 1 : 0)
  return __re_make(written(), sorted, base, info, has)
}

// ── Matching ──────────────────────────────────────────────────────────────

// What a way not taken goes back to, three words each: where to go on, or the register to put back (~register); the
// place in the text, or the register's value; and for a run the least place it may end at.
let trail = new Int32Array(1536), top = 0
let marks = new Int32Array(64)
let units = 0, size = 0, wide = false, folded = false

const keep = (a, b, c) => {
  if (top + 3 > trail.length) { const more = new Int32Array(trail.length * 2); more.set(trail); trail = more }
  trail[top] = a; trail[top + 1] = b; trail[top + 2] = c
  top += 3
}
const mark = (r, v) => { if (marks[r] !== v) { keep(~r, marks[r], 0); marks[r] = v } }
const isHigh = (c) => (c & 0xFC00) === 0xD800
const isLow = (c) => (c & 0xFC00) === 0xDC00
const after = (pos) => __re_unit(units, pos)
const isWord = (pos) => {
  if (pos < 0 || pos >= size) return false
  const c = after(pos)
  return c >= 97 && c <= 122 || c >= 65 && c <= 90 || c >= 48 && c <= 57 || c === 95 || folded && (c === 0x17F || c === 0x212A)
}
const isTerminator = (c) => c === 10 || c === 13 || c === 0x2028 || c === 0x2029
const inSet = (p, c) => {
  if (c < 128) return (steps[p + 3 + (c >> 5)] >> (c & 31) & 1) === 1
  let lo = 0, hi = steps[p + 2] - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, a = p + 7 + 2 * mid
    if (c < steps[a]) hi = mid - 1
    else if (c > steps[a + 1]) lo = mid + 1
    else return true
  }
  return false
}
// Past the character at \`pos\` where it is one of the step's (before it, where the step reads backwards), or -1
const one = (p, pos) => {
  let c = 0, to = 0
  if (steps[p + 1] === 0) {
    if (pos >= size) return -1
    c = after(pos); to = pos + 1
    if (wide && isHigh(c) && to < size && isLow(after(to))) { c = 0x10000 + (c - 0xD800) * 1024 + after(to) - 0xDC00; to++ }
  }
  else {
    if (pos <= 0) return -1
    to = pos - 1; c = after(to)
    if (wide && isLow(c) && to > 0 && isHigh(after(to - 1))) { to--; c = 0x10000 + (after(to) - 0xD800) * 1024 + c - 0xDC00 }
  }
  return (steps[p] === CHAR ? steps[p + 2] === c : inSet(p, c)) ? to : -1
}
// The form two letters that are one under \`i\` share
const formIn = (rows, c) => {
  for (let i = 0; i < rows.length; i += 4) if (c >= rows[i] && c <= rows[i + 1] && (c - rows[i]) % rows[i + 2] === 0) return c + rows[i + 3]
  return c
}
const formOf = (c) => c < 128 ? c >= 97 && c <= 122 ? c - 32 : c : wide ? formIn(FOLDED, formIn(UPPER, c)) : formIn(UPPER, c)
const pointAt = (i, limit) => { const c = after(i); return wide && isHigh(c) && i + 1 < limit && isLow(after(i + 1)) ? 0x10000 + (c - 0xD800) * 1024 + after(i + 1) - 0xDC00 : c }
// Whether the \`n\` units at \`a\` and at \`b\` are the same letters
const same = (a, b, n, ignoring) => {
  for (let k = 0; k < n; k++) {
    if (after(a + k) === after(b + k)) continue
    if (!ignoring) return false
    const from = k > 0 && wide && isLow(after(a + k)) && isHigh(after(a + k - 1)) ? k - 1 : k   // (the pair whose first half is the same)
    if (formOf(pointAt(a + from, a + n)) !== formOf(pointAt(b + from, b + n))) return false
  }
  return true
}

// Where what the steps from \`p\` match from \`pos\` ends, or -1, the captures as they were
const walk = (p, pos) => {
  const bottom = top
  while (true) {
    const op = steps[p]
    let on = true
    if (op === CHAR || op === SET) {
      const to = one(p, pos)
      if (to < 0) on = false
      else { pos = to; p += op === CHAR ? 3 : 7 + 2 * steps[p + 2] }
    }
    else if (op === RUN) {
      const least = steps[p + 1], most = steps[p + 2], q = p + 3
      let n = 0, floor = pos
      while (n < most) {
        const to = one(q, pos)
        if (to < 0) break
        pos = to; n++
        if (n === least) floor = pos
      }
      if (n < least) on = false
      else {
        p = q + (steps[q] === CHAR ? 3 : 7 + 2 * steps[q + 2])
        if (pos > floor) keep(p, before(pos, floor), floor)
      }
    }
    else if (op === SPLIT) { keep(p + steps[p + 2], pos, pos); p += steps[p + 1] }
    else if (op === JUMP) p += steps[p + 1]
    else if (op === SAVE) { mark(steps[p + 1], pos); p += 2 }
    else if (op === DONE) return pos
    else if (op === START) { on = pos === 0 || steps[p + 1] === 1 && isTerminator(after(pos - 1)); p += 2 }
    else if (op === END) { on = pos === size || steps[p + 1] === 1 && isTerminator(after(pos)); p += 2 }
    else if (op === WORD) { on = (isWord(pos - 1) !== isWord(pos)) === (steps[p + 1] === 0); p += 2 }
    else if (op === ZERO) { mark(steps[p + 1], 0); p += 2 }
    else if (op === LOOP) {
      const n = marks[steps[p + 1]], out = p + steps[p + 5]
      if (n < steps[p + 2]) p += 6
      else if (n >= steps[p + 3]) p = out
      else if (steps[p + 4] === 1) { keep(p + 6, pos, pos); p = out }
      else { keep(out, pos, pos); p += 6 }
    }
    else if (op === ENTER) {
      const r = steps[p + 1]
      mark(r, marks[r] + 1); mark(r + 1, pos)
      for (let k = steps[p + 2]; k < steps[p + 3]; k++) mark(k, -1)
      p += 4
    }
    else if (op === ROUND) {
      const r = steps[p + 1]
      if (pos === marks[r + 1] && marks[r] > steps[p + 2]) on = false
      else p += steps[p + 3]
    }
    else if (op === AGAIN) {
      const id = steps[p + 3], from = marks[2 * id], to = marks[2 * id + 1], n = to - from, ignoring = steps[p + 2] === 1
      if (from >= 0 && to >= 0) {
        const start = steps[p + 1] === 1 ? pos - n : pos
        if (start < 0 || start + n > size || !same(from, start, n, ignoring)) on = false
        else pos = steps[p + 1] === 1 ? start : start + n
      }
      p += 4
    }
    else if (op === LOOK) {
      const from = top, met = walk(p + 3, pos) >= 0
      on = met === (steps[p + 1] === 0)
      if (met && on) {
        // what it captured stays, and is put back with what came before it; its other ways are gone
        let kept = from
        for (let i = from; i < top; i += 3) if (trail[i] < 0) { trail[kept] = trail[i]; trail[kept + 1] = trail[i + 1]; trail[kept + 2] = 0; kept += 3 }
        top = kept
      }
      else if (met) undo(from)
      p += steps[p + 2]
    }
    if (on) continue
    while (true) {
      if (top === bottom) return -1
      top -= 3
      const to = trail[top]
      if (to < 0) { marks[~to] = trail[top + 1]; continue }
      const floor = trail[top + 2]
      p = to; pos = trail[top + 1]
      if (pos > floor) keep(to, before(pos, floor), floor)
      break
    }
  }
}
const undo = (from) => { while (top > from) { top -= 3; if (trail[top] < 0) marks[~trail[top]] = trail[top + 1] } }
// the place a character ahead of \`pos\`
const before = (pos, floor) => wide && pos - 2 >= floor && isLow(after(pos - 1)) && isHigh(after(pos - 2)) ? pos - 2 : pos - 1

let ended = -1
/** Where the first match from \`pos\` on begins in the \`length\` units at \`at\`, or -1; \`__re_end\` is where it ends. */
export let __re_find = (pattern, at, length, pos) => {
  const base = pattern | 0, p = base + HEAD, sticky = steps[base + 2] === 1, first = steps[base + 3], once = steps[base + 4] === 1, count = steps[base]
  units = at | 0; size = length | 0; wide = steps[base + 1] === 1; folded = steps[base + 5] === 1
  if (marks.length < count) marks = new Int32Array(count * 2)
  let i = pos | 0
  while (i <= size) {
    if (first >= 0) {
      if (sticky) { if (i >= size || after(i) !== first) break }
      else { while (i < size && after(i) !== first) i++; if (i >= size) break }
    }
    marks.fill(-1, 0, count)
    top = 0
    const to = walk(p, i)
    if (to >= 0) { marks[0] = i; ended = to; return i }
    if (sticky || once) break
    i += wide && i + 1 < size && isHigh(after(i)) && isLow(after(i + 1)) ? 2 : 1
  }
  ended = -1
  return -1
}
export let __re_end = () => ended
/** Where group \`k\` of the last match begins (2k) and ends (2k + 1), -1 for one that captured nothing. */
export let __re_mark = (k) => { const g = k | 0; return marks[g & ~1] < 0 || marks[g | 1] < 0 ? -1 : marks[g] }
`
