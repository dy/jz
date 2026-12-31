/**
 * ECMAScript's tokens (ECMA-262 12): white space and comments, names, numbers, strings,
 * templates, regular expressions, each checked where it is read. HTML-like comments,
 * `<!--` and `-->` (B.1.1), are none: they read as operators. The expression core
 * (subscript/parse) holds the text and the position; a reader here begins at its token,
 * leaves the position behind it and answers the value or the node.
 *
 * @module tokens
 */
import { cur, idx, seek } from 'subscript/parse'
import { ctx, err } from './ctx.js'
import { fromRadixDigits, toDecimalString, truncateLimbs } from './bignum.js'
import { checkRegExp } from './regex-syntax.js'
import { asciiPart, idStart, idPart, isSpace, lineEnd } from './unicode.js'

// Where the source starts among the compile's (ctx.js addSource); null for text the compiler wrote.
let base = 0
/** Refuse the source for what stands at `at`. */
export const fail = (message, at = idx) => {
  if (base != null) ctx.error.loc = base + at
  err(message, undefined, true)
}

export const digit = c => c >= 48 && c <= 57
const hex = c => digit(c) ? c - 48 : (c |= 32) >= 97 && c <= 102 ? c - 87 : -1
const high = c => c >= 0xd800 && c <= 0xdbff, low = c => c >= 0xdc00 && c <= 0xdfff
const pair = (h, l) => (h - 0xd800) * 1024 + l - 0xdc00 + 0x10000
/** Whether a text's surrogates stand in pairs. */
export const wellFormed = (text) => {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (low(c) || high(c) && !low(text.charCodeAt(++i))) return false
  }
  return true
}

// White space, line terminators and comments (12.2–12.4) from `i` on: the position of the
// token behind them, and in `crossed` whether a line ends on the way, in a comment too.
let crossed = false
const skim = (i) => {
  crossed = false
  for (;; i++) {
    const c = cur.charCodeAt(i)
    if (c === 32) continue
    if (c === 47) {
      const next = cur.charCodeAt(i + 1)
      if (next === 47) while (i + 1 < cur.length && !lineEnd(cur.charCodeAt(i + 1))) i++
      else if (next === 42) {
        const close = cur.indexOf('*/', i + 2)
        if (close < 0) fail('unterminated block comment', i)
        while (i <= close) if (lineEnd(cur.charCodeAt(i++))) crossed = true
      } else return i
    } else if (c < 33) {
      if (lineEnd(c)) crossed = true
      else if (!isSpace(c)) fail('Unexpected character', i)
    } else if (c < 128 || !isSpace(c)) return i
    else if (lineEnd(c)) crossed = true
  }
}

/** Whether a line ends in the gap before the token at the position. */
export let line = false
let settled = -1
/** The first character code of the token at the position, or behind the gap there; NaN at the source's end. */
export const space = () => {
  if (idx !== settled) {
    settled = skim(idx)
    line = crossed
    seek(settled)
  }
  return cur.charCodeAt(settled)
}
/** The position of the token at or behind `i`, or -1 where a line ends before it and `near` asks for one on its line. */
export const ahead = (i, near = false) => { const at = skim(i); return near && crossed ? -1 : at }

/** Begin a source that stands at `at` among the compile's. */
export const begin = (at) => { base = at; settled = octalAt = -1; line = false }

// The code point of the `\uXXXX` or `\u{X…}` at `i`, left in `point`, and the position behind it; -1 for none.
let point = 0
const codePoint = (i) => {
  if (cur.charCodeAt(i + 1) !== 117) return -1
  let n = i + 2, v = 0, h
  if (cur.charCodeAt(n) === 123) {
    while ((h = hex(cur.charCodeAt(++n))) >= 0) if ((v = v * 16 + h) > 0x10ffff) return -1
    if (n === i + 3 || cur.charCodeAt(n) !== 125) return -1
    point = v
    return n + 1
  }
  for (const last = n + 4; n < last; n++) { if ((h = hex(cur.charCodeAt(n))) < 0) return -1; v = v * 16 + h }
  point = v
  return n
}

/** Whether a name may begin with character code `c`: `readName` says whether one does. */
export const begins = c => asciiPart(c) ? c > 57 || c === 36 : c === 92 || c > 127
/** Whether the word `w` stands at `i`, whole and without escapes. */
export const wordAt = (w, i = idx) => {
  if (cur.substr(i, w.length) !== w) return false
  const c = cur.charCodeAt(i + w.length)
  return !(asciiPart(c) || c === 92 || c > 127 && !isSpace(c))
}

/** Whether the name read last was spelled with an escape: such a one is no keyword. */
export let escaped = false
/** The name at the position (12.7), its escapes decoded; '' where none begins. */
export const readName = () => {
  const from = idx
  let i = from
  escaped = false
  while (asciiPart(cur.charCodeAt(i))) i++
  const c = cur.charCodeAt(i)
  if (c !== 92 && !(c > 127)) { seek(i); return cur.slice(from, i) }
  let text = cur.slice(from, i)
  for (;;) {
    const c = cur.charCodeAt(i), next = cur.charCodeAt(i + 1)
    let cp = c, to = i + 1
    if (c === 92) {
      to = codePoint(i)
      cp = point
      escaped = true
    } else if (high(c) && low(next)) { cp = pair(c, next); to = i + 2 }
    if (to < 0 || !(text === '' ? idStart(cp) : idPart(cp))) {
      if (c === 92) fail('an escape in a name spells a character of names', i)
      seek(i)
      return text
    }
    text += c === 92 ? String.fromCodePoint(cp) : cur.slice(i, to)
    i = to
  }
}

// The digits of a radix at the position, without the `_` that may stand between two of them (12.9.3).
const digits = (radix) => {
  const from = idx
  let i = from, parted = false
  for (;; i++) {
    const c = cur.charCodeAt(i)
    if (c === 95) {
      const before = i > from ? hex(cur.charCodeAt(i - 1)) : -1, next = hex(cur.charCodeAt(i + 1))
      if (before < 0 || next < 0 || next >= radix) fail('a numeric separator stands between two digits', i)
      parted = true
    } else { const v = hex(c); if (v < 0 || v >= radix) break }
  }
  seek(i)
  const text = cur.slice(from, i)
  return parted ? text.replaceAll('_', '') : text
}
// `decimal` of an integer is what 64 bits hold of it (BigInt.asUintN(64, ·)); one that takes more has all its digits
// besides (prepare/handlers.js needsWide). A marker of its own: a raw `[, 5n]` is in the hosted compiler the bits of a number.
const bigint = (text, radix) => {
  const whole = fromRadixDigits(text, radix), kept = truncateLimbs(whole, 64)
  const node = ['bigint', toDecimalString(kept)]
  if (kept !== whole) {
    const all = toDecimalString(whole)
    if (all !== node[1]) node.push(all)
  }
  return node
}
/** The node of the numeric literal at the position (12.9.3, B.1.1). */
export const readNumber = (strict) => {
  const from = idx, first = cur.charCodeAt(from), second = cur.charCodeAt(from + 1) | 32
  const radix = first !== 48 ? 10 : second === 120 ? 16 : second === 111 ? 8 : second === 98 ? 2 : 10
  let node
  if (radix !== 10) {
    seek(from + 2)
    const text = digits(radix)
    if (text === '') fail(`a digit of base ${radix} is expected`)
    if (cur.charCodeAt(idx) === 110) { seek(idx + 1); node = bigint(text, radix) }
    else node = [, parseInt(text, radix)]
  } else {
    const whole = digits(10), legacy = whole.length > 1 && whole.charCodeAt(0) === 48
    const octal = legacy && !/[89]/.test(whole)
    if (legacy && (strict || idx - from > whole.length || cur.charCodeAt(idx) === 110))
      fail('strict code has no number with a leading zero, sloppy code none with a separator or an `n`', from)
    if (legacy) octalAt = from
    if (octal) node = [, parseInt(whole, 8)]
    else if (cur.charCodeAt(idx) === 110 && whole !== '') { seek(idx + 1); node = bigint(whole, 10) }
    else {
      let text = whole
      if (cur.charCodeAt(idx) === 46) { seek(idx + 1); text += '.' + digits(10) }
      if ((cur.charCodeAt(idx) | 32) === 101) {
        const sign = cur.charCodeAt(idx + 1), signed = sign === 43 || sign === 45
        seek(idx + (signed ? 2 : 1))
        const power = digits(10)
        if (power === '') fail('a digit of the exponent is expected')
        text += (sign === 45 ? 'e-' : 'e') + power
      }
      node = [, +text]
    }
  }
  const c = cur.charCodeAt(idx)
  if (asciiPart(c) || c === 92 || c > 127 && !isSpace(c)) fail('a name or a digit cannot follow a number at once')
  return node
}

// The escape at `i`, a backslash (12.9.4): the position behind it, its text left in `cooked`; -1 for one the
// grammar has not, `flaw` its fault. The escapes of a surrogate pair are one character.
let cooked = '', flaw = ''
const escape = (i) => {
  const c = cur.charCodeAt(i + 1)
  if (lineEnd(c)) { cooked = ''; return c === 13 && cur.charCodeAt(i + 2) === 10 ? i + 3 : i + 2 }
  if (c === 120) {
    const a = hex(cur.charCodeAt(i + 2)), b = hex(cur.charCodeAt(i + 3))
    if (a < 0 || b < 0) { flaw = 'invalid hexadecimal escape'; return -1 }
    cooked = String.fromCharCode(a * 16 + b)
    return i + 4
  }
  if (c === 117) {
    let to = codePoint(i), cp = point
    if (to < 0) { flaw = 'invalid Unicode escape'; return -1 }
    if (high(cp) && cur.charCodeAt(to) === 92) {
      const next = codePoint(to)
      if (next >= 0 && low(point)) { cp = pair(cp, point); to = next }
    }
    cooked = String.fromCodePoint(cp)
    return to
  }
  if (legacy(i)) { flaw = 'legacy escape'; return -1 }
  const k = 'nrtbfv0'.indexOf(cur.slice(i + 1, i + 2))
  cooked = k < 0 ? cur.slice(i + 1, i + 2) : '\n\r\t\b\f\v\0'[k]
  return i + 2
}
// Whether the escape at `i` is an octal one, `\8` or `\9` (B.1.2): `\0` is none unless a digit follows it.
const legacy = (i) => { const c = cur.charCodeAt(i + 1); return digit(c) && (c !== 48 || digit(cur.charCodeAt(i + 2))) }

/** Where the last such escape, or number with a leading zero, stands that sloppy code holds: -1 for none. */
export let octalAt = -1
/** The value of the string literal at the position (12.9.4). */
export const readString = (strict) => {
  const from = idx, quote = cur.charCodeAt(from)
  let parts = null, start = from + 1, i = start
  for (;;) {
    const c = cur.charCodeAt(i)
    if (c === quote) break
    if (c === 10 || c === 13) fail('line terminator in string literal', from)
    if (i >= cur.length) fail('unterminated string literal', from)
    if (c !== 92) { i++; continue }
    if (!parts) parts = []
    parts.push(cur.slice(start, i))
    if (legacy(i)) {
      if (strict) fail('legacy escape is forbidden in strict mode', i)
      octalAt = i
      let v = cur.charCodeAt(++i) - 48
      if (v > 7) parts.push(cur[i++])
      else {
        for (let d; (d = cur.charCodeAt(++i) - 48) >= 0 && d < 8 && v * 8 + d < 256 && i < octalAt + 4;) v = v * 8 + d
        parts.push(String.fromCharCode(v))
      }
    } else {
      const to = escape(i)
      if (to < 0) fail(flaw, i)
      parts.push(cooked)
      i = to
    }
    start = i
  }
  seek(i + 1)
  const tail = cur.slice(start, i)
  return parts ? parts.join('') + tail : tail
}

/** Whether the template text read last ends at a `${`. */
export let hole = false
/** The text of a template up to its backtick or `${`, read past it (12.9.6): a line ends in it by LF. Of a tagged
 *  one with an escape the grammar has not, undefined. */
export const readTemplate = (tagged) => {
  let parts = [], start = idx, i = start, whole = true
  for (;;) {
    const c = cur.charCodeAt(i)
    if (c === 96 || c === 36 && cur.charCodeAt(i + 1) === 123) break
    if (i >= cur.length) fail('unterminated template literal', start)
    if (c === 13) {
      parts.push(cur.slice(start, i), '\n')
      start = i += cur.charCodeAt(i + 1) === 10 ? 2 : 1
    } else if (c === 92) {
      const to = escape(i)
      if (to < 0) {
        if (!tagged) fail(`${flaw} in a template`, i)
        whole = false
        i += 2
      } else {
        parts.push(cur.slice(start, i), cooked)
        start = i = to
      }
    } else i++
  }
  hole = cur.charCodeAt(i) === 36
  seek(i + (hole ? 2 : 1))
  return !whole ? undefined : parts.length ? parts.join('') + cur.slice(start, i) : cur.slice(start, i)
}

/** The node of the regular expression at the position (12.9.5), its pattern and flags checked. */
export const readRegExp = () => {
  const from = idx
  let i = from + 1, inClass = false
  for (;; i++) {
    let c = cur.charCodeAt(i)
    if (c === 92) c = cur.charCodeAt(++i)
    else if (c === 91) inClass = true
    else if (c === 93) inClass = false
    else if (c === 47 && !inClass) break
    if (lineEnd(c) || i >= cur.length) fail('line terminator in regular expression', from)
  }
  const pattern = cur.slice(from + 1, i++)
  const at = i
  while (asciiPart(cur.charCodeAt(i)) || cur.charCodeAt(i) === 92) i++
  const flags = cur.slice(at, i)
  seek(i)
  checkRegExp(pattern, flags, (message) => fail(message, from))
  return flags ? ['//', pattern, flags] : ['//', pattern]
}
