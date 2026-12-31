/**
 * The grammar of regular expressions (ECMA-262 22.2.1, B.1.2): what a pattern and its flags
 * may be, asked where the literal is read (tokens.js) and of a `new RegExp` of constants. The
 * regular expressions' own compiler is module/regex.js.
 *
 * @module regex-syntax
 */
import { regexGroups } from './ast.js'
import { idPart, idStart } from './unicode.js'

// The length of the quantifier at `i`, 0 for none; a brace that opens none is a character (ECMA-262 B.1.2 ExtendedPatternCharacter).
const quantifierAt = (pattern, i, fail) => {
  if ('*+?'.includes(pattern[i])) return 1
  const m = pattern[i] === '{' ? /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i, i + 64)) : null
  if (m?.[2] && +m[1] > +m[2]) fail('regular expression quantifier range is reversed')
  return m ? m[0].length : 0
}
// The first of a text's characters that stands in it twice; '' for none.
const twice = (text) => { for (let i = 1; i < text.length; i++) if (text.indexOf(text[i]) < i) return text[i]; return '' }
/** The position past the class at `i` of a pattern under `v`, where it holds classes of its own, their operations or texts
 *  (`[[a-z]--[aeiou]]`, `[\q{ab}]`); 0 for one of characters and ranges, -1 for one without an end. */
export const setOfSets = (pattern, i) => {
  for (let depth = 0, sets = false; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '\\') { if (pattern[++i] === 'q') sets = true }
    else if (c === '[') { if (depth++) sets = true }
    else if (c === ']') { if (!--depth) return sets ? i + 1 : 0 }
    else if ((c === '&' || c === '-') && pattern[i + 1] === c) sets = true
  }
  return -1
}
const hexAt = (pattern, i, n) => { const h = pattern.slice(i, i + n); return h.length === n && /^[0-9A-Fa-f]+$/.test(h) ? parseInt(h, 16) : -1 }
// One walk of a pattern (ECMA-262 22.2.1, B.1.2): the bounds of a class's ranges, what a quantifier stands after, the
// groups' names. An escaped bracket opens nothing, and a class's own text is characters.
const checkPattern = (pattern, unicode, sets, fail) => {
  // the groups' names, where a `\k` refers to one, and the groups open
  const names = new Set(), refs = [], open = [], n = pattern.length
  let i = 0
  // The code point of the `\u` escape at `i`, past it; -1 for none.
  const codePoint = () => {
    if (pattern[i + 1] !== 'u') return -1
    if (pattern[i + 2] === '{') { const end = pattern.indexOf('}', i), v = hexAt(pattern, i + 3, end - i - 3); i = end + 1 || n; return v }
    const v = hexAt(pattern, i + 2, 4), next = v >= 0xd800 && v < 0xdc00 && pattern[i + 6] === '\\' && pattern[i + 7] === 'u' ? hexAt(pattern, i + 8, 4) : -1
    i += next >= 0xdc00 && next < 0xe000 ? 12 : 6
    return next >= 0xdc00 && next < 0xe000 ? (v - 0xd800) * 1024 + next - 0xdc00 + 0x10000 : v
  }
  // A group's name at `i`, past its `>`, its escapes decoded.
  const groupName = () => {
    for (let name = ''; ;) {
      let c = pattern.codePointAt(i)
      if (c === 62 && name) { i++; return name }
      if (c === 92) c = codePoint()
      else i += c > 0xffff ? 2 : 1
      if (!(name ? idPart(c) : idStart(c))) fail('invalid regular expression group name')
      name += String.fromCodePoint(c)
    }
  }
  // Under `u` an escape is one of the grammar's: a syntax character, or what means something there.
  const checkEscape = (within) => {
    const e = pattern[i + 1] ?? '', next = pattern[i + 2] ?? ''
    if (e === 'u') {
      const v = next === '{' ? hexAt(pattern, i + 3, pattern.indexOf('}', i) - i - 3) : hexAt(pattern, i + 2, 4)
      if (v < 0) fail('invalid regular expression Unicode escape')
      if (v > 0x10ffff) fail('regular expression Unicode escape is out of range')
    } else if (e >= '1' && e <= '9') {
      if (within || +/^\d+/.exec(pattern.slice(i + 1))[0] > regexGroups(pattern)) fail('legacy decimal escape is invalid in Unicode regular expression')
    } else if (!(e === 'x' ? hexAt(pattern, i + 2, 2) >= 0 : e === 'c' ? /^[A-Za-z]/.test(next) : e === '0' ? !/^\d/.test(next)
      : e === 'k' ? !within && next === '<' : e === 'p' || e === 'P' ? next === '{' && pattern.includes('}', i) : e === '-' ? within : e === 'B' ? !within : e !== '' && ('^$\\.*+?()[]{}|/bdDsSwWfnrtv'.includes(e) || within && sets && '&!#%,:;<=>@`~'.includes(e))))
      fail(`invalid escape \\${e} in Unicode regular expression`)
  }
  // past the braces of the escape that ends at `i`, `\u{…}` or `\p{…}`: nothing in them is the pattern's
  const braced = () => { if (pattern[i] === '{' && 'upP'.includes(pattern[i - 1])) i = pattern.indexOf('}', i) + 1 || n }
  // a class's character, by its code; -1 for a set of them (`\d`). Under `v` some stand behind a backslash alone: what its
  // notation is made of, two of one mark.
  const atom = () => {
    if (sets && ('(){}/|-'.includes(pattern[i]) || pattern[i] === pattern[i + 1] && '!#$%*+,.:;<=>?@^`~'.includes(pattern[i])))
      fail(`a '${pattern[i]}' stands behind a backslash in a class of a regular expression with the flag 'v'`)
    const c = unicode ? pattern.codePointAt(i) : pattern.charCodeAt(i)
    if (c !== 92) { i += c > 0xffff ? 2 : 1; return c }
    if (unicode) checkEscape(true)
    const e = pattern[i + 1]
    i += 2
    if (e === 'd' || e === 'D' || e === 's' || e === 'S' || e === 'w' || e === 'W') return -1
    if (e === 'p' || e === 'P') { if (unicode) braced(); return unicode ? -1 : e.charCodeAt(0) }
    if (e === 'k') refs.push(n)
    if (e === 'x' || e === 'u') {
      if (unicode && e === 'u' && pattern[i] === '{') { const end = pattern.indexOf('}', i), v = parseInt(pattern.slice(i + 1, end), 16); i = end + 1 || n; return v }
      const w = e === 'x' ? 2 : 4, v = hexAt(pattern, i, w)
      if (v < 0) return e.charCodeAt(0)
      i += w
      return v
    }
    if (e === 'c') { const v = pattern.charCodeAt(i) | 32; if (v < 97 || v > 122) { i--; return 92 } i++; return v & 31 }
    if (e >= '0' && e <= '7') { let v = +e; while (pattern[i] >= '0' && pattern[i] <= '7' && v * 8 + +pattern[i] < 256) v = v * 8 + +pattern[i++]; return v }
    const at = 'bfnrtv'.indexOf(e)
    return e === undefined ? -1 : at < 0 ? e.charCodeAt(0) : [8, 12, 10, 13, 9, 11][at]
  }
  const classed = () => {
    if (sets) {                                   // (classes of classes: what their compiler refuses, module/regex.js)
      const past = setOfSets(pattern, i)
      if (past < 0) fail('regular expression class opened and not closed')
      if (past) { i = past; return }
    }
    i += pattern[i + 1] === '^' ? 2 : 1
    while (i < n && pattern[i] !== ']') {
      const lo = atom()
      if (pattern[i] !== '-' || i + 1 >= n || pattern[i + 1] === ']') continue
      i++
      const hi = atom()
      if (lo < 0 || hi < 0) { if (unicode) fail('regular expression character range is bounded by a set'); continue }
      if (lo > hi) fail('regular expression character range is reversed')
    }
    if (i++ >= n) fail('regular expression class opened and not closed')
  }
  // what stands before: '' for what a quantifier may repeat
  let before = 'regular expression quantifier has no target'
  const none = before
  while (i < n) {
    const c = pattern[i], q = quantifierAt(pattern, i, fail)
    if (q) {
      if (before) fail(before)
      i += q
      if (pattern[i] === '?') i++
      before = none
    } else if (c === '\\') {
      if (i + 1 >= n) fail('regular expression ends in a backslash')
      if (unicode) checkEscape(false)
      if (pattern[i + 1] === 'k') refs.push(i + 2)
      before = pattern[i + 1] === 'b' || pattern[i + 1] === 'B' ? none : ''
      i += 2
      if (unicode) braced()
    }
    else if (c === '[') { classed(); before = '' }
    else if (c === '(') {
      const form = /^\(\?(?:([=!])|(<[=!])|(<)|([ims]*)(-[ims]*)?:)/.exec(pattern.slice(i, i + 12))
      if (!form) { if (pattern[++i] === '?') fail('invalid regular expression group') }
      else {
        i += form[0].length
        if (form[3]) {
          const name = groupName()
          if (names.has(name)) fail(`duplicate regular expression group '${name}'`)
          names.add(name)
        }
        // (its flags: none twice, and some where a `-` stands)
        const flags = (form[4] ?? '') + (form[5] ?? '')
        if (flags === '-' || twice(flags)) fail('invalid regular expression group')
      }
      open.push(form?.[1] ? 'ahead' : form?.[2] ? 'behind' : '')
      before = none
    } else if (c === ')') {
      if (!open.length) fail('regular expression group closed and not opened')
      const look = open.pop()
      before = look === 'behind' ? 'lookbehind assertion cannot be quantified' : look && unicode ? 'assertion cannot be quantified in Unicode regular expression' : ''
      i++
    } else {
      if (unicode && (c === '{' || c === '}' || c === ']')) fail(`a '${c}' of its own is invalid in Unicode regular expression`)
      before = c === '|' || c === '^' || c === '$' ? none : ''
      i++
    }
  }
  if (open.length) fail('regular expression group opened and not closed')
  // a `\k` names a group in a pattern that has named ones, and is a `k` in another
  if (unicode || names.size) for (const at of refs) {
    i = at + 1
    if (pattern[at] !== '<' || !names.has(groupName())) fail('regular expression backreference to a group the pattern has not')
  }
}

/** Refuse a regular expression whose flags or pattern the grammar has not: `fail` is given what is wrong with it. */
export const checkRegExp = (pattern, flags, fail) => {
  for (const flag of flags) if (!'dgimsuvy'.includes(flag)) fail(`invalid regular expression flag '${flag}'`)
  if (twice(flags)) fail(`duplicate regular expression flag '${twice(flags)}'`)
  const sets = flags.includes('v'), unicode = flags.includes('u')
  if (unicode && sets) fail("regular expression flags 'u' and 'v' are mutually exclusive")
  checkPattern(pattern, unicode || sets, sets, fail)
}
const refuse = (message) => { throw new SyntaxError(message) }
/** Whether a pattern and its flags are a regular expression's. */
export const isRegExp = (pattern, flags) => { try { checkRegExp(pattern, flags, refuse); return true } catch { return false } }
