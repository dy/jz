/**
 * Regex module — parser, WAT codegen, and integration.
 *
 * Parses regex patterns into lispy AST, compiles to WASM matching functions.
 * Regex literals become compile-time WASM functions, methods dispatch statically.
 *
 * @module regex
 */

import { typed, asF64, asI32, asI64, UNDEF_NAN, NULL_NAN, TRUE_IR, FALSE_IR, mkPtrIR, allocPtr, freshId, temp, tempI32, tempI64, toInt32, toNumF64, toStrI64 } from '../src/ir.js'
import { walkAst, callNode, regexGroups } from '../src/ast.js'
import { emit, argIR, deps, storedValue } from '../src/bridge.js'
import { ctx, err, inc, PTR, LAYOUT, registerGetter, declGlobal, registerResetHook } from '../src/ctx.js'
import { OBJECT_SCHEMA_HI_MASK, objectSchemaGuardHex, encodePtrHi } from '../layout.js'
import print from 'watr/print'
import { throwErrorWat, throwHelperName } from './core/error-object.js'
import { TOMB_NAN, TRUE_NAN, FALSE_NAN } from '../src/ir/sentinels.js'
import { EMPTY_STRING, replacementHasPatterns, replaceWith } from './string.js'
import { casesOf } from './regex/case.js'
import { heldPatterns, MADE_SLOTS } from './regex/held.js'
import { memberUses } from '../src/member-uses.js'
import { setOfSets } from '../src/regex-syntax.js'
import { REGEX_FLAG_PROPS } from '../src/evaluation-effects.js'
import { K, core, hasTag, isNullable, tagOf } from '../src/summary/kind.js'

const fullUnicode = flags => flags.includes('u') || flags.includes('v')
// Past the unit at `at` of the units at `off`, or past the pair that begins there (AdvanceStringIndex, 22.2.7.3).
const stepIR = (unicode, off, len, at) => unicode ? (inc('__regex_step'), ['call', '$__regex_step', off, len, at]) : ['i32.add', at, ['i32.const', 1]]
const stepWat = (unicode, at) => unicode ? `(call $__regex_step (local.get $off) (local.get $len) ${at})` : `(i32.add ${at} (i32.const 1))`

/** The object of a match's named groups, `valueOf(i)` the text of group `i` or undefined. */
const groupsObject = (names, valueOf) => {
  ctx.module.include('collection')
  inc('__hash_new_small', '__hash_set')
  const groups = temp('mkg')
  return ['block', ['result', 'f64'], ['local.set', `$${groups}`, ['call', '$__hash_new_small']],
    ...names.flatMap((name, i) => name ? [['local.set', `$${groups}`, ['f64.reinterpret_i64', ['call', '$__hash_set',
      ['i64.reinterpret_f64', ['local.get', `$${groups}`]], asI64(emit(['str', name])), ['i64.reinterpret_f64', valueOf(i)]]]]] : []),
    ['local.get', `$${groups}`]]
}

// Build IR that constructs a match array: [full, cap1, cap2, ...]
// strLocal, msLocal, meLocal are local names (i32 for ms/me, f64 for str).
// Captures read from globals $__re_g${i}_start / _end. -1 → undefined.
const buildMatchArr = (strLocal, msLocal, meLocal, nGroups, groupNames = []) => {
  const N = nGroups + 1
  // Canonical 16-byte header (__alloc_hdr: propsPtr@-16, len@-8, cap@-4),
  // NOT a hand-rolled 8-byte alloc — __dyn_get_t_h's ARRAY branch always
  // reads the propsPtr word at off-16 (FOURTH mechanism, .work/evidence.md
  // §Region arena: a short header aliases whatever memory preceded the
  // allocation). This array is an especially direct instance: a named-group
  // match result feeds STRAIGHT into `$__dyn_set` below (`.groups`), so a
  // missing propsPtr word doesn't just misread stale bytes on a later
  // access — it corrupts whatever memory preceded this allocation the
  // moment the dyn-props sidecar is created.
  inc('__alloc_hdr', '__mkptr', '__str_slice')
  const arr = tempI32('mka')
  const arrPtr = temp('mkap')
  const captures = []
  const named = groupNames.some(Boolean)
  for (let i = 1; i <= nGroups; i++) {
    captures[i] = [tempI32('mkgs'), tempI32('mkge')]
  }
  // `index` and `input` (22.2.7.2 steps 20-21) live in the array's property
  // sidecar; they are materialized only when the program reads either name.
  const { read } = memberUses()
  const extras = ['index', 'input'].filter(k => read.has(k))
  if (named || extras.length) {
    ctx.module.include('collection')
    inc('__dyn_set')
  }
  const captureValue = i => ['if', ['result', 'f64'],
    ['i32.lt_s', ['local.get', `$${captures[i][0]}`], ['i32.const', 0]],
    ['then', ['f64.const', `nan:${UNDEF_NAN}`]],
    ['else', ['call', '$__str_slice', ['i64.reinterpret_f64', ['local.get', `$${strLocal}`]],
      ['local.get', `$${captures[i][0]}`], ['local.get', `$${captures[i][1]}`]]]]
  const stmts = [
    ['local.set', `$${arr}`, ['call', '$__alloc_hdr', ['i32.const', N], ['i32.const', N]]],
    ['f64.store', ['local.get', `$${arr}`],
      ['call', '$__str_slice', ['i64.reinterpret_f64', ['local.get', `$${strLocal}`]],
        ['local.get', `$${msLocal}`], ['local.get', `$${meLocal}`]]],
  ]
  for (let i = 1; i <= nGroups; i++) {
    stmts.push(['local.set', `$${captures[i][0]}`, ['global.get', `$__re_g${i}_start`]])
    stmts.push(['local.set', `$${captures[i][1]}`, ['global.get', `$__re_g${i}_end`]])
  }
  for (let i = 1; i <= nGroups; i++) {
    stmts.push(['f64.store', ['i32.add', ['local.get', `$${arr}`], ['i32.const', i * 8]],
      captureValue(i)])
  }
  stmts.push(['local.set', `$${arrPtr}`, mkPtrIR(PTR.ARRAY, 0, ['local.get', `$${arr}`])])
  for (const key of extras) stmts.push(['drop', ['call', '$__dyn_set',
    ['i64.reinterpret_f64', ['local.get', `$${arrPtr}`]],
    asI64(emit(['str', key])),
    key === 'index' ? ['i64.reinterpret_f64', ['f64.convert_i32_s', ['local.get', `$${msLocal}`]]] : ['i64.reinterpret_f64', ['local.get', `$${strLocal}`]]]])
  if (named) stmts.push(['drop', ['call', '$__dyn_set',
    ['i64.reinterpret_f64', ['local.get', `$${arrPtr}`]],
    asI64(emit(['str', 'groups'])),
    ['i64.reinterpret_f64', groupsObject(groupNames, captureValue)]]])
  stmts.push(['local.get', `$${arrPtr}`])
  return ['block', ['result', 'f64'], ...stmts]
}

// === Parser ===

const PIPE = 124, STAR = 42, PLUS = 43, QUEST = 63, DOT = 46,
  LBRACK = 91, RBRACK = 93, LPAREN = 40, RPAREN = 41,
  LBRACE = 123, RBRACE = 125, CARET = 94, DOLLAR = 36,
  BSLASH = 92, DASH = 45, COLON = 58, EQUAL = 61, EXCL = 33, LT = 60, GT = 62

let src, idx, groupNum, groupNames, groupCount, unicode, sets

// Reset choreography: parseRegex() already resets this state at its own entry
// (below) — required intra-compile, since one program can contain many regex
// literals — but that leaves it invisible to reset()/beginSession()'s single
// choreography (a second, independent reset point). Registering a defensive
// session-boundary reset costs nothing and means a stale parse left mid-pattern
// by a thrown SyntaxError in a PRIOR compile can never be read by code that
// inspects this state before the next parseRegex() call runs.
const resetRegexParseState = () => { src = undefined; idx = 0; groupNum = 0; groupNames = []; groupCount = 0; unicode = sets = false }
registerResetHook(resetRegexParseState)

const cur = () => src.charCodeAt(idx),
  peek = () => src[idx],
  skip = (n = 1) => (idx += n, src[idx - n]),
  eof = () => idx >= src.length,
  perr = msg => { throw SyntaxError(`Regex: ${msg} at ${idx}`) }

const readChar = () => {
  const n = unicode && src.codePointAt(idx) > 65535 ? 2 : 1
  const text = src.slice(idx, idx + n); idx += n; return text
}

/** Parse regex pattern → AST */
export const parseRegex = (pattern, flags = '') => {
  src = pattern; idx = 0; groupNum = 0; groupNames = []; groupCount = regexGroups(pattern); sets = flags.includes('v'); unicode = sets || flags.includes('u')
  if (flags.includes('d')) throw SyntaxError(`Regex: the flag 'd' of /${pattern}/${flags} is not supported: a match has no \`indices\``)
  let ast = parseAlt()
  if (!eof()) perr('Unexpected ' + peek())
  if (typeof ast === 'string') ast = ['seq', ast]
  if (flags) ast.flags = flags
  ast.groups = groupNum
  if (groupNames.length) ast.groupNames = groupNames
  resolveNamedBackrefs(ast, groupNames)
  return ast
}

// Rewrite ['\k', name] placeholders → the SAME ['\N'] node numbered backrefs
// produce (in place, post-parse so forward references resolve). The match VM
// supports \1–\9 — a named group past index 9 can't be referenced by name.
const resolveNamedBackrefs = (node, names) => walkAst(node, { enter: n => {
  if (n[0] === '\\k') {
    const i = names.indexOf(n[1])
    if (i < 0) perr(`Named backreference to undefined group '${n[1]}'`)
    if (i > 9) perr('Named backreference to a group past index 9 unsupported')
    n.length = 1
    n[0] = '\\' + i
    return false
  }
} })

const parseAlt = () => {
  const alts = [parseSeq()]
  while (cur() === PIPE) { skip(); alts.push(parseSeq()) }
  return alts.length === 1 ? alts[0] : ['|', ...alts]
}

const parseSeq = () => {
  const items = []
  while (!eof() && cur() !== PIPE && cur() !== RPAREN) items.push(parseQuantified())
  if (items.length === 0) return ['seq']
  if (items.length === 1) return items[0]
  return ['seq', ...items]
}

const parseQuantified = () => {
  let node = parseAtom()
  while (true) {
    const c = cur()
    if (c === STAR) { skip(); node = ['*', node] }
    else if (c === PLUS) { skip(); node = ['+', node] }
    else if (c === QUEST) { skip(); node = ['?', node] }
    else if (c === LBRACE && isRepeatStart()) { node = parseRepeat(node) }
    else break
    if (cur() === QUEST) { skip(); node[0] += '?' }
  }
  return node
}

const parseRepeat = node => {
  skip() // {
  let min = parseNum(), max = min
  if (cur() === 44) { skip(); max = cur() === RBRACE ? Infinity : parseNum() }
  cur() === RBRACE || perr('Expected }'); skip()
  return ['{}', node, min, max]
}

const isRepeatStart = () => {
  let i = idx + 1
  if (src.charCodeAt(i) < 48 || src.charCodeAt(i) > 57) return false
  while (src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) i++
  if (src.charCodeAt(i) === RBRACE) return true
  if (src.charCodeAt(i) !== 44) return false
  i++
  while (src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) i++
  return src.charCodeAt(i) === RBRACE
}

const parseNum = () => {
  let n = 0
  while (cur() >= 48 && cur() <= 57) { n = n * 10 + (cur() - 48); skip() }
  return n
}

const parseAtom = () => {
  const c = cur()
  if (c === CARET) { skip(); return ['^'] }
  if (c === DOLLAR) { skip(); return ['$'] }
  if (c === DOT) { skip(); return ['.'] }
  if (c === LBRACK) return parseClass()
  if (c === LPAREN) return parseGroup()
  if (c === BSLASH) return parseEscape()
  return readChar()
}

const parseClass = () => {
  if (sets && setOfSets(src, idx)) perr('a class of classes, of their operations (`&&`, `--`) or of texts (`\\q{…}`) is not supported: write the characters it holds, or alternatives')
  skip() // [
  const negated = cur() === CARET; if (negated) skip()
  const items = []
  while (cur() !== RBRACK && !eof()) {
    const c = parseClassChar()
    if (cur() !== DASH || src.charCodeAt(idx + 1) === RBRACK) { items.push(c); continue }
    skip()
    const hi = parseClassChar()
    // (a set bounds no range: the dash is a character there, B.1.2)
    if (Array.isArray(c) || Array.isArray(hi)) items.push(c, '-', hi)
    else items.push(['-', c, hi])
  }
  cur() === RBRACK || perr('Unclosed ['); skip()
  return [negated ? '[^]' : '[]', ...items]
}

const parseClassChar = () => {
  if (cur() === BSLASH) {
    skip(); const c = peek()
    if ('dDwWsS'.includes(c)) { skip(); return ['\\' + c] }
    if (c === 'p' || c === 'P') perr('Unicode property escape \\p{…}/\\P{…} not supported (no Unicode property tables shipped) — use an explicit character class instead')
    if (c === 'b') { skip(); return '\b' }
    return c >= '0' && c <= '9' ? parseOctal() : parseEscapeChar()
  }
  return readChar()
}

const parseEscape = () => {
  skip()
  const c = peek()
  if (c >= '1' && c <= '9') {
    let end = idx
    while (src.charCodeAt(end) >= 48 && src.charCodeAt(end) <= 57) end++
    const n = +src.slice(idx, end)
    if (n > groupCount) return parseOctal()
    if (n > 9) perr('Backreference to a group past index 9 unsupported')
    skip(); return ['\\' + c]
  }
  // \k<name> — parse to a placeholder; parseRegex resolves it to the group's
  // NUMBERED backref node once all groups are known (forward refs included),
  // so the compile/match VM needs no new cases.
  if (c === 'k' && src.charCodeAt(idx + 1) === LT) { skip(); skip(); return ['\\k', parseGroupName()] }
  // \p{…}/\P{…} need the Unicode property tables (multi-KB) — out of scope.
  // Falling through would match the LITERAL text "p{…}" — silently wrong.
  if (c === 'p' || c === 'P') perr('Unicode property escape \\p{…}/\\P{…} not supported (no Unicode property tables shipped) — use an explicit character class instead')
  if ('dDwWsS'.includes(c)) { skip(); return ['\\' + c] }
  if (c === 'b' || c === 'B') { skip(); return ['\\' + c] }
  return parseEscapeChar()
}

// Digits that name no group: up to three of an octal code, or an 8 or a 9 itself (B.1.2 LegacyOctalEscapeSequence).
const parseOctal = () => {
  if (cur() >= 56) return skip()
  let n = 0
  for (let i = 0; i < 3 && cur() >= 48 && cur() < 56 && n * 8 + cur() - 48 < 256; i++) n = n * 8 + skip().charCodeAt(0) - 48
  return String.fromCharCode(n)
}

const isHex = (s, n) => s.length === n && [...s].every(ch => ch >= '0' && ch <= '9' || (ch = ch.toLowerCase()) >= 'a' && ch <= 'f')

const parseEscapeChar = () => {
  if (cur() === 48) return parseOctal()
  const c = skip()
  if (c === 'n') return '\n'
  if (c === 'r') return '\r'
  if (c === 't') return '\t'
  if (c === 'f') return '\f'
  if (c === 'v') return '\v'
  if (c === 'c') {
    const letter = cur() | 32
    if (letter >= 97 && letter <= 122) { skip(); return String.fromCharCode(letter & 31) }
    idx--; return '\\'   // (no letter: the backslash is itself, and a `c` follows)
  }
  if (c === 'x') { const h = src.slice(idx, idx + 2); if (!isHex(h, 2)) return c; idx += 2; return String.fromCharCode(parseInt(h, 16)) }
  if (c === 'u') {
    if (unicode && cur() === LBRACE) {
      skip(); const start = idx
      while (!eof() && cur() !== RBRACE) skip()
      const cp = parseInt(src.slice(start,idx),16)
      if (cur() !== RBRACE || !(cp >= 0 && cp <= 0x10FFFF)) perr('Invalid Unicode escape')
      skip(); return String.fromCodePoint(cp)
    }
    const h = src.slice(idx, idx + 4); if (!isHex(h, 4)) return c; idx += 4
    const unit = parseInt(h,16)
    if (unicode && unit >= 0xD800 && unit <= 0xDBFF && src.slice(idx,idx+2) === '\\u') {
      const low = parseInt(src.slice(idx+2,idx+6),16)
      if (low >= 0xDC00 && low <= 0xDFFF) { idx += 6; return String.fromCharCode(unit,low) }
    }
    return String.fromCharCode(unit)
  }
  return c
}

const parseGroup = () => {
  skip()
  let type = '()', groupId = null, groupName = null
  if (cur() === QUEST) {
    skip(); const c = cur()
    if (c === COLON) { skip(); type = '(?:)' }
    else if (c === EQUAL) { skip(); type = '(?=)' }
    else if (c === EXCL) { skip(); type = '(?!)' }
    else if (c === LT) {
      skip(); const c2 = cur()
      if (c2 === EQUAL) { skip(); type = '(?<=)' }
      else if (c2 === EXCL) { skip(); type = '(?<!)' }
      else { groupName = parseGroupName(); groupId = ++groupNum }
    } else perr('Invalid group syntax — supported forms: (?:…) (?=…) (?!…) (?<=…) (?<!…) (?<name>…)')
  } else groupId = ++groupNum
  const inner = parseAlt()
  cur() === RPAREN || perr('Unclosed ('); skip()
  if (groupName) groupNames[groupId] = groupName
  // Carry the capture name IN the group node (4th element) as well as the module-level
  // groupNames array. The AST structure survives the parse→compile handoff intact (it
  // drives codegen), whereas the self-compile kernel drops mutations to the module-level
  // groupNames array — so `.groups` was never built. compileRegexToStdlib reads names
  // back via collectGroupNames(ast), which works in both legs.
  return groupId ? (groupName ? [type, inner, groupId, groupName] : [type, inner, groupId]) : [type, inner]
}

// Walk a parsed regex AST and return a `groupId → name` array for named captures,
// sourced from the group nodes' 4th element (set by parseGroup). Kernel-safe: relies
// only on the surviving AST structure, not module-level parse state.
const collectGroupNames = (node, out = []) => {
  walkAst(node, { enter: n => {
    if (n[0] === '()' && typeof n[2] === 'number' && typeof n[3] === 'string') out[n[2]] = n[3]
  } })
  return out
}

const isGroupNameStart = c =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95

const isGroupNameContinue = c => isGroupNameStart(c) || (c >= 48 && c <= 57)

const parseGroupName = () => {
  const start = idx
  isGroupNameStart(cur()) || perr('Invalid group name — must start with a letter, $, or _')
  skip()
  while (!eof() && cur() !== GT) {
    isGroupNameContinue(cur()) || perr('Invalid group name — only letters, digits, $, or _ after the first character')
    skip()
  }
  cur() === GT || perr('Unclosed group name')
  const name = src.slice(start, idx)
  skip()
  return name
}


// === WAT Codegen ===

const CHAR_CLASS_WAT = {
  d: '(i32.and (i32.ge_u (local.get $char) (i32.const 48)) (i32.le_u (local.get $char) (i32.const 57)))',
  w: '(i32.or (i32.or (i32.and (i32.ge_u (local.get $char) (i32.const 97)) (i32.le_u (local.get $char) (i32.const 122))) (i32.and (i32.ge_u (local.get $char) (i32.const 65)) (i32.le_u (local.get $char) (i32.const 90)))) (i32.or (i32.and (i32.ge_u (local.get $char) (i32.const 48)) (i32.le_u (local.get $char) (i32.const 57))) (i32.eq (local.get $char) (i32.const 95))))',
  s: '(call $__strws (local.get $char))'
}

// The test of `\d`, `\w` or `\s`. Under `i` with `u` the word characters are also those that fold to one (WordCharacters).
const FOLDED_WORD = [0x17F, 0x212A]
const foldsWord = (cls, c) => cls === 'w' && c.unicode && c.ignoreCase
const classTest = (cls, c) => !foldsWord(cls, c) ? CHAR_CLASS_WAT[cls]
  : FOLDED_WORD.reduce((test, u) => `(i32.or ${test} (i32.eq (local.get $char) (i32.const ${u})))`, CHAR_CLASS_WAT.w)

// The unit at $pos
const LOAD_CHAR = '(local.set $char (i32.load16_u (i32.add (local.get $str) (i32.shl (local.get $pos) (i32.const 1)))))'

const isHigh = u => `(i32.lt_u (i32.sub ${u} (i32.const 0xD800)) (i32.const 1024))`, isLow = u => `(i32.lt_u (i32.sub ${u} (i32.const 0xDC00)) (i32.const 1024))`
const PAIR = `(i32.add (i32.const 65536) (i32.add
              (i32.shl (i32.sub (local.get $char) (i32.const 0xD800)) (i32.const 10))
              (i32.sub (local.get $low) (i32.const 0xDC00))))`
// The character a match reads next, in $char: the one at $pos, or, in a lookbehind (`c.back`), the one that ends there.
// Under `u` a surrogate pair is one, $width units wide.
const loadChar = c => c.back ? loadCharBefore(c) : LOAD_CHAR + (c.unicode ? `
    (local.set $width (i32.const 1))
    (if (i32.and (i32.lt_u (i32.sub (local.get $char) (i32.const 0xD800)) (i32.const 1024))
          (i32.lt_u (i32.add (local.get $pos) (i32.const 1)) (local.get $len)))
      (then
        (local.set $low (i32.load16_u offset=2 (i32.add (local.get $str) (i32.shl (local.get $pos) (i32.const 1)))))
        (if (i32.lt_u (i32.sub (local.get $low) (i32.const 0xDC00)) (i32.const 1024))
          (then (local.set $width (i32.const 2))
            (local.set $char ${PAIR})))))` : '')
const loadCharBefore = c => `(local.set $char ${UNIT_AT('(i32.sub (local.get $pos) (i32.const 1))')})` + (c.unicode ? `
    (local.set $width (i32.const 1))
    (if (i32.and ${isLow('(local.get $char)')} (i32.gt_u (local.get $pos) (i32.const 1)))
      (then
        (local.set $low (local.get $char))
        (local.set $char ${UNIT_AT('(i32.sub (local.get $pos) (i32.const 2))')})
        (if ${isHigh('(local.get $char)')}
          (then (local.set $width (i32.const 2)) (local.set $char ${PAIR}))
          (else (local.set $char (local.get $low))))))` : '')
const noChar = c => c.back ? '(i32.eqz (local.get $pos))' : '(i32.ge_u (local.get $pos) (local.get $len))'
const advanceChar = c => `(local.set $pos (i32.${c.back ? 'sub' : 'add'} (local.get $pos) ${c.unicode ? '(local.get $width)' : '(i32.const 1)'}))`

/**
 * Compile regex AST → WAT matching function.
 * Generated: (func $name (param $str i32) (param $len i32) (param $start i32) (result i32))
 * Returns end position of match, or -1 on failure.
 *
 * A pattern is tried in the order the language says, and what fails goes back to the last choice that had another way.
 * Two forms hold those choices. Where each is a run of one character or an alternative that stands once in the pattern,
 * the code nests: the rest of the pattern is compiled inside the choice, which tries it again (`compileNode`). A repeated
 * group makes choices each time round, as many as the text has, and a lookaround drops those its body made: such a
 * pattern keeps them on a stack (`emitNode`), but for the parts that need none.
 */
export const compileRegex = (ast, name = 'regex_match', shared = false) => {
  const groups = ast.groups || 0
  const flags = ast.flags || ''
  const c = {
    ignoreCase: flags.includes('i'), dotAll: flags.includes('s'), multiline: flags.includes('m'), unicode: flags.includes('u') || flags.includes('v'),
    labelId: 0, locals: [], code: [], failLabel: null,
    back: false,           // reading backwards, in a lookbehind
    closed: new Set(),     // the groups the code so far has closed
    shared, head: -1, labels: 0, depth: 0,   // the stack's (below)
  }

  const locals = ['$pos i32', '$save i32', '$char i32', '$match i32', '$width i32', '$low i32']
  for (let i = 1; i <= groups; i++) locals.push(`$g${i}_start i32`, `$g${i}_end i32`)
  c.code.push('(local.set $pos (local.get $start))')
  // Init capture locals to -1 (unmatched / undefined)
  for (let i = 1; i <= groups; i++) {
    c.code.push(`(local.set $g${i}_start (i32.const -1))`)
    c.code.push(`(local.set $g${i}_end (i32.const -1))`)
  }
  if (nests(ast, c)) compileNode(ast, c); else emitNode(ast, DONE, c)
  // On success, publish captures to module globals (read by .string:match / .regex:exec)
  const publish = []
  for (let i = 1; i <= groups; i++) {
    publish.push(`(global.set $__re_g${i}_start (local.get $g${i}_start))`)
    publish.push(`(global.set $__re_g${i}_end (local.get $g${i}_end))`)
  }
  const code = c.head < 0 ? [...c.code, ...publish, '(local.get $pos)'] : withStack(c, publish)

  return `(func $${name} (param $str i32) (param $len i32) (param $start i32) (result i32)
    (local ${locals.join(') (local ')})
    ${[...c.locals, ...code].join('\n    ')}
  )`
}

const CHAR_OPS = new Set(['[]', '[^]', '.', '\\d', '\\D', '\\w', '\\W', '\\s', '\\S'])
const LOOK_OPS = new Set(['(?=)', '(?!)', '(?<=)', '(?<!)'])
/** A quantifier's bounds, null for another node: `{ min, max, lazy }`. */
const boundsOf = (node) => {
  const op = node[0], lazy = op.length > 1 && op.endsWith('?'), sign = lazy ? op.slice(0, -1) : op
  return sign === '*' ? { min: 0, max: Infinity, lazy } : sign === '+' ? { min: 1, max: Infinity, lazy } : sign === '?' ? { min: 0, max: 1, lazy }
    : sign === '{}' ? { min: node[2], max: node[3], lazy } : null
}
/** The node a non-capturing group stands for. */
const bare = (node) => Array.isArray(node) && node[0] === '(?:)' ? bare(node[1]) : node
/** Whether a node reads one character and has one way to. */
const isChar = (node) => typeof node === 'string' || CHAR_OPS.has(node[0])

/** Whether the nested form holds the pattern: repeats of one character, no lookaround, and no more than NEST_COPIES copies of
 *  what follows an alternative, which each alternative takes one of. Under `u` a repeat's count is no distance. */
const nests = (ast, c) => {
  const holds = (node) => {
    if (typeof node === 'string') return true
    if (LOOK_OPS.has(node[0])) return false
    const q = boundsOf(node)
    if (q) return isChar(bare(node[1])) && !(c.unicode && q.min > 1)
    return !Array.isArray(node[1]) && node[0] !== 'seq' && node[0] !== '|' || node.slice(1).every(n => typeof n === 'number' || holds(n))
  }
  const copies = (node, more) => {
    if (typeof node === 'string') return 1
    if (node[0] === '|') { const each = node.slice(1).map(n => copies(n, more)); return more ? each.reduce((a, b) => a + b, 0) : Math.max(...each) }
    if (node[0] === 'seq') return node.slice(1).reduce((a, n, i) => a * copies(n, more || i < node.length - 2), 1)
    return node[0] === '()' || node[0] === '(?:)' ? copies(node[1], more) : 1
  }
  return holds(ast) && copies(ast, false) <= NEST_COPIES
}
const NEST_COPIES = 16

// === What a match may begin with ===
//
// A run that stops at a character the rest of the pattern cannot begin with gives none back: `\w+` before an `@` has one
// way to match, and so has the group `(?:\d+,)*` before a letter. `firstOf` answers the characters a node may begin with, where
// `follow` is what may come after it, as ranges [from, to] of units (code points under `u`), END among them for the end of
// the input; ANY where that is not known or no character need be read; DONE where what comes after cannot fail.
const END = -1, LAST = 0x10FFFF, ANY = null, DONE = [[-2, -2]]
const EVERY = [[0, LAST]]
const TERMINATORS = [[10, 10], [13, 13], [0x2028, 0x2029]]
const SETS = {
  d: [[48, 57]], w: [[48, 57], [65, 90], [95, 95], [97, 122]],
  s: [[9, 13], [32, 32], [160, 160], [0x1680, 0x1680], [0x2000, 0x200A], [0x2028, 0x2029], [0x202F, 0x202F], [0x205F, 0x205F], [0x3000, 0x3000], [0xFEFF, 0xFEFF]],
}
const without = (ranges) => {
  const out = []
  let at = 0
  for (const [lo, hi] of ranges.slice().sort((a, b) => a[0] - b[0])) { if (lo > at) out.push([at, lo - 1]); at = Math.max(at, hi + 1) }
  if (at <= LAST) out.push([at, LAST])
  return out
}
const both = (a, b) => a === DONE || b === DONE ? DONE : a === ANY || b === ANY ? ANY : [...a, ...b]
const apart = (a, b) => a !== ANY && b !== ANY && a !== DONE && b !== DONE && !a.some(([lo, hi]) => b.some(([from, to]) => lo <= to && from <= hi))
/** The characters a node of one reads. */
const charsOf = (node, c) => {
  if (typeof node === 'string') { const n = codeOf(node, c); return c.ignoreCase ? casesOf(n, n, c.unicode) : [[n, n]] }
  const op = node[0]
  if (op === '.') return c.dotAll ? EVERY : without(TERMINATORS)
  if (op[0] === '\\') {
    const cls = op[1].toLowerCase(), set = foldsWord(cls, c) ? [...SETS.w, ...FOLDED_WORD.map(u => [u, u])] : SETS[cls]
    return op[1] < 'a' ? without(set) : set
  }
  const all = []
  for (const item of node.slice(1)) {
    if (Array.isArray(item) && item[0] === '-') { const lo = codeOf(item[1], c), hi = codeOf(item[2], c); all.push(...c.ignoreCase ? casesOf(lo, hi, c.unicode) : [[lo, hi]]) }
    else all.push(...charsOf(item, c))
  }
  return op === '[^]' ? without(all) : all
}
const firstOf = (node, follow, c) => {
  if (isChar(node)) return charsOf(node, c)
  const op = node[0], q = boundsOf(node)
  if (q) {
    if (q.max === 0) return follow
    if (mayBeEmpty(node[1])) return ANY
    const first = firstOf(node[1], ANY, c)
    return q.min > 0 ? first : both(first, follow)
  }
  if (op === 'seq') return firstFrom(inOrder(node, c), 0, follow, c)
  if (op === '()' || op === '(?:)') return firstOf(node[1], follow, c)
  if (op === '|') return node.slice(1).map(n => firstOf(n, follow, c)).reduce(both)
  if (op === 'captureEnd') return follow
  if (op === (c.back ? '^' : '$')) return c.multiline ? [[END, END], ...TERMINATORS] : [[END, END]]
  if (op[0] === '\\' && op[1] >= '1' && op[1] <= '9') return ANY
  return follow === DONE ? ANY : follow   // an assertion: what follows is still to be read, if it holds
}
/** What `items` may begin with from the one at `i` on. */
const firstFrom = (items, i, follow, c) => i >= items.length ? follow : firstOf(items[i], mayBeEmpty(items[i]) ? firstFrom(items, i + 1, follow, c) : ANY, c)
/** The items of a sequence in the order they are read. */
const inOrder = (node, c) => c.back ? node.slice(1).reverse() : node.slice(1)
const mayBeEmpty = (node) => patternMinLen(node) === 0
/** Whether rounds of `node` that end where they must give none back: the rest cannot begin with what a round does. */
const settles = (node, follow, c) => !mayBeEmpty(node) && (follow === DONE || apart(firstOf(node, ANY, c), follow))

// === Choices that nest ===

const compileSeq = (items, c) => {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!Array.isArray(item) || i >= items.length - 1) { compileNode(item, c); continue }
    // A branch succeeds only when the rest of the sequence succeeds too.
    // Flatten groups into the same continuation, retaining capture boundaries.
    const rest = items.slice(i + 1)
    if (item[0] === 'seq') { compileSeq([...item.slice(1), ...rest], c); return }
    if (item[0] === '()' || item[0] === '(?:)') {
      const id = item[0] === '()' ? item[2] : null
      if (id != null) c.code.push(`(local.set $g${id}_start (local.get $pos))`)
      compileSeq([item[1], ...(id == null ? [] : [['captureEnd', id]]), ...rest], c)
      return
    }
    if (item[0] === '|') { compileAlt(item.slice(1), c, rest); return }
    const q = boundsOf(item)
    if (q) {
      // A character run gives none back where the rest cannot begin with one of its own, or cannot fail.
      const one = bare(item[1]), follow = firstFrom(rest, 0, DONE, c)
      if (settles(one, follow, c)) { compileRepeatN(one, q.min, q.lazy && follow === DONE ? q.min : q.max, c); continue }
      if (q.lazy) compileLazyBacktrack(one, q, rest, c); else compileGreedyBacktrack(one, q, rest, c)
      return
    }
    compileNode(item, c)
  }
}

/** A run of a character, as long as it can be, and the rest of the sequence: one given back at a time while the rest fails. */
const compileGreedyBacktrack = (node, { min, max }, rest, c) => {
  // Save position before greedy matching
  const saveL = `$gbt_${c.labelId++}`
  const okL = `$gbt_ok_${c.labelId++}`
  c.locals.unshift(`(local ${saveL} i32)`)
  c.locals.unshift(`(local ${okL} i32)`)
  c.code.push(`(local.set ${saveL} (local.get $pos))`)

  // Greedy loop: match as many as possible
  compileRepeatN(node, min, max, c)

  // pos is now at max greedy match end
  // Backtrack loop: try rest, on fail give back one char and retry
  const btLoop = `$bt_${c.labelId++}`
  const btEnd = `$bt_end_${c.labelId++}`
  const btFail = `$bt_fail_${c.labelId++}`
  const btSave = `$bt_sv_${c.labelId++}`
  c.locals.unshift(`(local ${btSave} i32)`)

  c.code.push(`(local.set ${okL} (i32.const 0))`)
  c.code.push(`(block ${btEnd}`)
  c.code.push(`(loop ${btLoop}`)
  // Check min constraint: pos - greedyStart >= min
  if (min > 0) {
    c.code.push(`(br_if ${btEnd} (i32.lt_s (i32.sub (local.get $pos) (local.get ${saveL})) (i32.const ${min})))`)
  } else {
    c.code.push(`(br_if ${btEnd} (i32.lt_s (local.get $pos) (local.get ${saveL})))`)
  }
  // Save pos for restore on failure
  c.code.push(`(local.set ${btSave} (local.get $pos))`)
  // Try rest of sequence
  c.code.push(`(block ${btFail}`)
  const saved = c.failLabel; c.failLabel = btFail
  compileSeq(rest, c)
  c.failLabel = saved
  // Rest succeeded
  c.code.push(`(local.set ${okL} (i32.const 1))`)
  c.code.push(`(br ${btEnd})`)
  c.code.push(')') // end btFail block
  // Rest failed: give back one character
  c.code.push(`(local.set $pos (local.get ${btSave}))`)
  stepBack(c, '(i32.const 0)')
  c.code.push(`(br ${btLoop})`)
  c.code.push(')') // end loop
  c.code.push(')') // end block

  // Check if backtracking succeeded
  c.code.push(`(if (i32.eqz (local.get ${okL}))`)
  emitFail(c)
  c.code.push(')')
}

/** `$pos` moved back over one character, no further than `lo`: a surrogate pair is one under `u`. */
const stepBack = (c, lo) => {
  c.code.push(`(local.set $pos (i32.${c.back ? 'add' : 'sub'} (local.get $pos) (i32.const 1)))`)
  if (c.unicode) c.code.push(`(if (i32.${c.back ? 'lt_s' : 'gt_s'} (local.get $pos) ${lo}) (then
        (if (i32.and ${isLow(UNIT_AT('(local.get $pos)'))} ${isHigh(UNIT_AT('(i32.sub (local.get $pos) (i32.const 1))'))})
          (then (local.set $pos (i32.${c.back ? 'add' : 'sub'} (local.get $pos) (i32.const 1)))))))`)
}

/** A run of a character, as short as it can be, and the rest of the sequence: one more read while the rest fails. */
const compileLazyBacktrack = (node, { min, max }, rest, c) => {
  // Match minimum required
  for (let i = 0; i < min; i++) compileNode(node, c)

  // Lazy expand loop: try rest first, on fail match one more and retry
  const okL = `$lz_ok_${c.labelId++}`
  const ltLoop = `$lz_${c.labelId++}`
  const ltEnd = `$lz_end_${c.labelId++}`
  const ltFail = `$lz_fail_${c.labelId++}`
  const ltSave = `$lz_sv_${c.labelId++}`
  const countL = `$lz_n_${c.labelId++}`
  c.locals.unshift(`(local ${okL} i32)`)
  c.locals.unshift(`(local ${ltSave} i32)`)
  c.locals.unshift(`(local ${countL} i32)`)

  c.code.push(`(local.set ${okL} (i32.const 0))`)
  c.code.push(`(local.set ${countL} (i32.const 0))`)
  c.code.push(`(block ${ltEnd}`)
  c.code.push(`(loop ${ltLoop}`)
  // Save pos before trying rest
  c.code.push(`(local.set ${ltSave} (local.get $pos))`)
  // Try rest of sequence
  c.code.push(`(block ${ltFail}`)
  const saved = c.failLabel; c.failLabel = ltFail
  compileSeq(rest, c)
  c.failLabel = saved
  // Rest succeeded
  c.code.push(`(local.set ${okL} (i32.const 1))`)
  c.code.push(`(br ${ltEnd})`)
  c.code.push(')') // end ltFail block
  // Rest failed: one more, up to the most the quantifier takes
  if (max !== Infinity) c.code.push(`(br_if ${ltEnd} (i32.ge_u (local.get ${countL}) (i32.const ${max - min})))`)
  c.code.push(`(local.set $pos (local.get ${ltSave}))`)
  // Try to match one more instance of the quantified node
  const tryMore = `$lz_try_${c.labelId++}`
  c.code.push(`(block ${tryMore}`)
  const saved2 = c.failLabel; c.failLabel = tryMore
  compileNode(node, c)
  c.failLabel = saved2
  c.code.push(`(local.set ${countL} (i32.add (local.get ${countL}) (i32.const 1)))`)
  c.code.push(`(br ${ltLoop})`)
  c.code.push(')') // end tryMore block
  // Can't match more: fail entirely
  c.code.push(')') // end loop
  c.code.push(')') // end block

  c.code.push(`(if (i32.eqz (local.get ${okL}))`)
  emitFail(c)
  c.code.push(')')
}

const compileNode = (node, c) => {
  if (typeof node === 'string') { compileLiteral(node, c); return }
  const op = node[0], q = boundsOf(node)
  // (nothing comes after a repeat compiled here: it gives none back, and a lazy one takes its least)
  if (q) { compileRepeatN(bare(node[1]), q.min, q.lazy ? q.min : q.max, c); return }
  switch (op) {
    case 'captureEnd': c.code.push(`(local.set $g${node[1]}_end (local.get $pos))`); c.closed.add(node[1]); break
    case 'seq': compileSeq(node.slice(1), c); break
    case '|': compileAlt(node.slice(1), c); break
    case '[]': compileClassN(node.slice(1), false, c); break
    case '[^]': compileClassN(node.slice(1), true, c); break
    case '.': compileDot(c); break
    case '^': compileAnchorStart(c); break
    case '$': compileAnchorEnd(c); break
    case '()': compileCapture(node[2], c, () => compileNode(node[1], c)); break
    case '(?:)': compileNode(node[1], c); break
    case '\\d': compileCharClassN('d', false, c); break
    case '\\D': compileCharClassN('d', true, c); break
    case '\\w': compileCharClassN('w', false, c); break
    case '\\W': compileCharClassN('w', true, c); break
    case '\\s': compileCharClassN('s', false, c); break
    case '\\S': compileCharClassN('s', true, c); break
    case '\\b': compileWordBoundary(false, c); break
    case '\\B': compileWordBoundary(true, c); break
    case '\\1': case '\\2': case '\\3': case '\\4': case '\\5':
    case '\\6': case '\\7': case '\\8': case '\\9':
      compileBackref(parseInt(op[1]), c); break
  }
}

/** The branch a failure takes: to the choice around it, to the stack's last one, or out. */
const failing = c => c.failLabel ? `(br ${c.failLabel})` : c.head < 0 ? '(return (i32.const -1))' : '(br $fail)'
const emitFail = c => c.code.push(`(then ${failing(c)})`)

const compileLiteral = (ch, c) => {
  const code = codeOf(ch, c), cases = c.ignoreCase ? casesOf(code, code, c.unicode) : [[code, code]]
  c.code.push(`(if ${noChar(c)}`); emitFail(c); c.code.push(')')
  c.code.push(loadChar(c))
  const not = cases.map(([lo, hi]) => lo === hi ? `(i32.ne (local.get $char) (i32.const ${lo}))` : `(i32.eqz ${rangeTest([lo, hi])})`)
  c.code.push(`(if ${not.reduce((a, b) => `(i32.and ${a} ${b})`)}`)
  emitFail(c); c.code.push(')')
  c.code.push(advanceChar(c))
}

/** Capture group ids contained in a subpattern. Quantifier/alternation attempts
 *  must clear these to -1 (undefined) before each try (ES RepeatMatcher clears
 *  contained captures on every repetition; only the matching alternation branch
 *  may leave captures set) — otherwise a failed attempt's partial `$gN_start`
 *  write leaks into the published globals as a garbage slice. */
const groupIdsIn = (node, out = []) => {
  if (!Array.isArray(node)) return out
  if (typeof node[0] === 'string' && node[0].charCodeAt(0) === 40 && typeof node[2] === 'number') out.push(node[2])
  for (const ch of node) groupIdsIn(ch, out)
  return out
}
const resetCaptures = (node, c) => {
  for (const id of groupIdsIn(node))
    c.code.push(`(local.set $g${id}_start (i32.const -1))`, `(local.set $g${id}_end (i32.const -1))`)
}

const compileAlt = (branches, c, rest = []) => {
  const save = `$alt_pos_${c.labelId++}`
  c.locals.unshift(`(local ${save} i32)`)
  const endLabel = `$alt_end_${c.labelId++}`, before = c.closed
  c.code.push(`(block ${endLabel}`)
  for (let i = 0; i < branches.length; i++) {
    const isLast = i === branches.length - 1
    const tryLabel = `$alt_try_${c.labelId++}`
    if (!isLast) { c.code.push(`(block ${tryLabel}`); c.code.push(`(local.set ${save} (local.get $pos))`) }
    const saved = c.failLabel
    if (!isLast) c.failLabel = tryLabel
    resetCaptures(['seq', ['|', ...branches], ...rest], c)
    c.closed = new Set(before)
    compileSeq([branches[i], ...rest], c)
    c.failLabel = saved
    if (!isLast) {
      c.code.push(`(br ${endLabel})`); c.code.push(')') // end try block
      c.code.push(`(local.set $pos (local.get ${save}))`)
    }
  }
  c.code.push(')')
}

/** From `min` to `max` rounds of `node`, as many as there are, none given back: a round has one way to match (`round`
 *  compiles it). One that fails leaves the captures of the round before. */
const compileRepeatN = (node, min, max, c, round = null) => {
  if (max === 0) return
  const loopLabel = `$rep_loop_${c.labelId++}`, endLabel = `$rep_end_${c.labelId++}`
  const countLocal = `$count_${c.labelId++}`
  c.locals.unshift(`(local ${countLocal} i32)`)
  c.code.push(`(local.set ${countLocal} (i32.const 0))`)

  const gids = groupIdsIn(node)
  const sv = new Map(gids.map(id => [id, [`$rsv${c.labelId}_g${id}s`, `$rsv${c.labelId}_g${id}e`]]))
  const save = round ? `$rsv${c.labelId}` : '$save'   // a round of its own may hold another run
  c.labelId++
  if (round) c.locals.unshift(`(local ${save} i32)`)
  for (const [s, e] of sv.values()) c.locals.unshift(`(local ${s} i32)`, `(local ${e} i32)`)

  c.code.push(`(block ${endLabel}`); c.code.push(`(loop ${loopLabel}`)
  if (max !== Infinity) c.code.push(`(br_if ${endLabel} (i32.ge_u (local.get ${countLocal}) (i32.const ${max})))`)
  c.code.push(`(local.set ${save} (local.get $pos))`)
  for (const [id, [s, e]] of sv) c.code.push(`(local.set ${s} (local.get $g${id}_start))`, `(local.set ${e} (local.get $g${id}_end))`)
  const tryLabel = `$rep_try_${c.labelId++}`
  c.code.push(`(block ${tryLabel}`)
  const saved = c.failLabel; c.failLabel = tryLabel
  resetCaptures(node, c)   // ES RepeatMatcher: clear contained captures per attempt
  if (round) round(); else compileNode(node, c)
  c.failLabel = saved
  c.code.push(`(local.set ${countLocal} (i32.add (local.get ${countLocal}) (i32.const 1)))`)
  c.code.push(`(br ${loopLabel})`); c.code.push(')') // end try
  c.code.push(`(local.set $pos (local.get ${save}))`)
  for (const [id, [s, e]] of sv) c.code.push(`(local.set $g${id}_start (local.get ${s}))`, `(local.set $g${id}_end (local.get ${e}))`)
  c.code.push(')'); c.code.push(')') // end loop, block

  if (min > 0) {
    c.code.push(`(if (i32.lt_u (local.get ${countLocal}) (i32.const ${min}))`)
    emitFail(c); c.code.push(')')
  }
}

// === Choices on a stack ===
//
// The matcher runs the pattern forward; where it has a choice it pushes what the other way needs and the label that takes
// it. `$fail` pops the last label and goes there: to the next alternative, to the end of a repeat that could have gone on,
// to one character fewer, or to a label that puts back what a round overwrote (its captures, its count) and fails on. With
// nothing left the match fails. A label stands at the top of the code, so any choice can be gone back to however many
// rounds stand between (`withStack` lays the code out). Parts with one way to match (`oneWay`) push nothing and nest.
//
// An entry is its values, then its label, a word each. The stack takes the free memory past the heap, which nothing
// allocates from while a match runs; in memory shared with other threads, a block of the instance's own.

/** What the code needs before the first label or push: from here on a failure pops. */
const needStack = (c) => { if (c.head < 0) c.head = c.code.length }
const newLabel = (c) => c.labels++
const newLocal = (c, name) => { const l = `$${name}_${c.labelId++}`; c.locals.unshift(`(local ${l} i32)`); return l }
// In the code: [PLACE, l] a label, [JUMP, l] the branch to it, [LABEL, l] its number.
const PLACE = 0, JUMP = 1, LABEL = 2
const get = l => `(local.get ${l})`
const entrySize = n => 4 * n + 4
const push = (c, values, label) => {
  const size = entrySize(values.length), top = `(i32.add (local.get $sp) (i32.const ${size}))`
  c.code.push(c.shared
    ? `(if (i32.gt_u ${top} (global.get $__re_limit)) (then (local.set $sp (call $__re_more (local.get $sp) (i32.const ${size}))) (local.set $base (global.get $__re_stack))))`
    : `(if (i32.gt_u ${top} (global.get $__heap_end)) (then (call $__memgrow ${top})))`)
  values.forEach((v, i) => c.code.push(`(i32.store offset=${4 * i} (local.get $sp) ${v})`))
  c.code.push(`(i32.store offset=${size - 4} (local.get $sp) (i32.const`, [LABEL, label], '))', `(local.set $sp ${top})`)
}
/** The values of the entry whose label was popped, back in `locals`. */
const pop = (c, locals) => {
  c.code.push(`(local.set $sp (i32.sub (local.get $sp) (i32.const ${4 * locals.length})))`)
  locals.forEach((l, i) => c.code.push(`(local.set ${l} (i32.load offset=${4 * i} (local.get $sp)))`))
}
const jump = (c, label) => c.code.push([JUMP, label])
const place = (c, label) => c.code.push([PLACE, label])

const withStack = (c, publish) => {
  const head = c.code.slice(0, c.head), tail = c.code.slice(c.head), at = new Map()
  for (const x of tail) if (typeof x !== 'string' && x[0] === PLACE) at.set(x[1], at.size + 1)
  c.locals.unshift('(local $sp i32) (local $base i32) (local $pc i32)')
  const base = `(local.set $sp (local.tee $base (global.get ${c.shared ? '$__re_stack' : '$__heap'})))`
  const out = [...head, base, '(loop $run', '(block $fail']
  let now = 0, order = ''
  for (let i = at.size; i >= 0; i--) out.push(`(block $L${i}`)
  for (let i = 0; i <= at.size; i++) order += ` $L${i}`
  out.push(`(br_table${order} (local.get $pc))`, ')')
  for (const x of tail) {
    if (typeof x === 'string') { out.push(x); continue }
    const to = at.get(x[1])
    if (x[0] === PLACE) { out.push(')'); now = to }
    else if (x[0] === LABEL) out.push(String(to))
    else out.push(to > now ? `(br $L${to})` : `(local.set $pc (i32.const ${to})) (br $run)`)
  }
  out.push(...publish, '(return (local.get $pos))', ')')
  out.push('(if (i32.eq (local.get $sp) (local.get $base)) (then (return (i32.const -1))))',
    '(local.set $sp (i32.sub (local.get $sp) (i32.const 4)))', '(local.set $pc (i32.load (local.get $sp)))', '(br $run)', ')', '(unreachable)')
  return out
}

/** What may come after a round of the repeat `node`: another, or what follows the repeat. */
const afterRound = (node, min, max, follow, c) => {
  if (mayBeEmpty(node)) return ANY   // (a round that read nothing fails)
  if (max === 1) return follow
  return follow === DONE ? (min > 1 ? ANY : DONE) : both(firstOf(node, ANY, c), follow)
}
/** Whether a repeat takes its rounds and gives none back, each with one way to match. */
const oneWayRounds = (body, min, max, follow, c) => (min === max || settles(body, follow, c)) && oneWay(body, afterRound(body, min, max, follow, c), c)
/** Whether the alternative at `i` of `branches` leaves the later ones nothing: they begin with other characters, or what follows cannot fail. */
const sole = (branches, i, follow, c) => {
  if (follow === DONE) return true
  const first = firstOf(branches[i], follow, c)
  return branches.slice(i + 1).every(b => apart(first, firstOf(b, follow, c)))
}
/** Whether `node` matches in one way from where it begins, so that what follows has nothing to go back to in it. */
const oneWay = (node, follow, c) => {
  if (typeof node === 'string') return true
  const op = node[0], q = boundsOf(node)
  if (q) { const max = q.lazy && follow === DONE ? q.min : q.max; return max === 0 || oneWayRounds(node[1], q.min, max, follow, c) }
  if (op === 'seq') { const items = inOrder(node, c); return items.every((n, i) => oneWay(n, firstFrom(items, i + 1, follow, c), c)) }
  if (op === '()' || op === '(?:)') return oneWay(node[1], follow, c)
  if (op === '|') { const all = node.slice(1); return all.every((n, i) => (i === all.length - 1 || sole(all, i, follow, c)) && oneWay(n, follow, c)) }
  if (LOOK_OPS.has(op)) { const back = c.back; c.back = op[2] === '<'; const one = oneWay(node[1], DONE, c); c.back = back; return one }
  return true
}

/** `node`, where `follow` may come after it: `$pos` past it, or a failure. */
const emitNode = (node, follow, c) => {
  if (isChar(node)) { compileNode(node, c); return }
  const op = node[0], q = boundsOf(node)
  if (q) emitRepeat(node[1], q, follow, c)
  else if (op === 'seq') { const items = inOrder(node, c); items.forEach((n, i) => emitNode(n, firstFrom(items, i + 1, follow, c), c)) }
  else if (op === '()') compileCapture(node[2], c, () => emitNode(node[1], follow, c))
  else if (op === '(?:)') emitNode(node[1], follow, c)
  else if (op === '|') emitAlt(node, follow, c)
  else if (LOOK_OPS.has(op)) emitLook(node, c)
  else compileNode(node, c)
}

const emitAlt = (node, follow, c) => {
  const branches = node.slice(1), nested = oneWay(node, follow, c), out = nested ? `$alt_end_${c.labelId++}` : newLabel(c), save = newLocal(c, 'alt_pos')
  if (nested) c.code.push(`(block ${out}`); else needStack(c)
  branches.forEach((branch, i) => {
    if (i === branches.length - 1) { emitNode(branch, follow, c); return }
    const again = nested || oneWay(branch, follow, c) && sole(branches, i, follow, c) ? null : newLabel(c)
    if (oneWay(branch, follow, c)) {
      // it fails without a choice of its own: the next is a branch away, and an entry only where this one matched
      const next = `$alt_next_${c.labelId++}`, saved = c.failLabel
      c.code.push(`(local.set ${save} (local.get $pos))`, `(block ${next}`)
      c.failLabel = next
      emitNode(branch, follow, c)
      c.failLabel = saved
      if (again !== null) push(c, [get(save)], again)
      if (nested) c.code.push(`(br ${out})`); else jump(c, out)
      c.code.push(')', `(local.set $pos (local.get ${save}))`)
      if (again !== null) { const on = newLabel(c); jump(c, on); place(c, again); pop(c, ['$pos']); place(c, on) }
    } else {
      push(c, [get('$pos')], again)
      emitNode(branch, follow, c)
      jump(c, out)
      place(c, again); pop(c, ['$pos'])
    }
    resetCaptures(branch, c)
  })
  if (nested) c.code.push(')'); else place(c, out)
}

const emitRepeat = (node, { min, max, lazy }, follow, c) => {
  if (lazy && follow === DONE) { max = min; lazy = false }
  if (max === 0) return
  if (max === 1 && min === 1) { emitNode(node, follow, c); return }
  const after = afterRound(node, min, max, follow, c)
  if (oneWayRounds(node, min, max, follow, c)) { const one = bare(node); compileRepeatN(one, min, max, c, isChar(one) ? null : () => emitNode(one, after, c)); return }
  needStack(c)
  if (isChar(bare(node))) emitRun(bare(node), min, max, lazy, c)
  else if (max === 1) emitOption(node, lazy, after, c)
  else emitRounds(node, min, max, lazy, after, c)
}

/** A run of a character, one given back or one more read at a time: one entry holds how far it can go. */
const emitRun = (node, min, max, lazy, c) => {
  const again = newLabel(c), on = newLabel(c), bound = newLocal(c, 'run')
  if (min === 1) compileNode(node, c); else if (min) compileRepeatN(node, min, min, c)
  if (lazy) {
    const held = max === Infinity ? ['$pos'] : ['$pos', bound]
    if (max !== Infinity) c.code.push(`(local.set ${bound} (i32.const ${max - min}))`)
    jump(c, on)
    place(c, again); pop(c, held)
    compileNode(node, c)
    if (max !== Infinity) c.code.push(`(local.set ${bound} (i32.sub (local.get ${bound}) (i32.const 1)))`)
    place(c, on)
    if (max !== Infinity) c.code.push(`(if (local.get ${bound}) (then`)
    push(c, held.map(get), again)
    if (max !== Infinity) c.code.push('))')
    return
  }
  c.code.push(`(local.set ${bound} (local.get $pos))`)
  compileRepeatN(node, 0, max - min, c)
  jump(c, on)
  place(c, again); pop(c, ['$pos', bound])
  stepBack(c, get(bound))
  place(c, on)
  c.code.push(`(if (i32.ne (local.get $pos) (local.get ${bound})) (then`)
  push(c, [get('$pos'), get(bound)], again)
  c.code.push('))')
}

/** `node?`: what it captured is nothing where it is passed over. A round that read nothing fails (22.2.2.3.1, step 2.b). */
const emitOption = (node, lazy, after, c) => {
  const other = newLabel(c), out = newLabel(c), undo = newLabel(c), from = mayBeEmpty(node) ? newLocal(c, 'from') : null, held = from !== null && c.depth > 0
  push(c, [get('$pos')], other)
  if (lazy) { jump(c, out); place(c, other); pop(c, ['$pos']) }
  if (held) push(c, [get(from)], undo)
  if (from !== null) c.code.push(`(local.set ${from} (local.get $pos))`)
  emitNode(node, after, c)
  if (from !== null) c.code.push(`(if (i32.eq (local.get $pos) (local.get ${from})) (then ${failing(c)}))`)
  if (!lazy || held) jump(c, out)
  if (held) { place(c, undo); pop(c, [from]); c.code.push(failing(c)) }
  if (!lazy) { place(c, other); pop(c, ['$pos']); resetCaptures(node, c) }
  place(c, out)
}

/** Rounds of a group: before each past the least, an entry for the other way (to stop, or, lazy, to go on). A round
 *  overwrites the count, where it began and its captures: an entry puts them back when it is gone back past. */
const emitRounds = (node, min, max, lazy, after, c) => {
  const top = newLabel(c), must = newLabel(c), begin = newLabel(c), other = newLabel(c), out = newLabel(c), undo = newLabel(c)
  const count = min > 1 || max !== Infinity ? newLocal(c, 'n') : null, from = mayBeEmpty(node) ? newLocal(c, 'from') : null, mark = from === null ? null : newLocal(c, 'mark')
  const kept = [...count === null ? [] : [count], ...from === null ? [] : [from], ...groupIdsIn(node).flatMap(id => [`$g${id}_start`, `$g${id}_end`])]
  if (count !== null) {
    if (c.depth > 0) push(c, kept.map(get), undo)
    c.code.push(`(local.set ${count} (i32.const 0))`)
  } else if (min) jump(c, must)
  place(c, top)
  if (count !== null && min) { c.code.push(`(if (i32.lt_u (local.get ${count}) (i32.const ${min})) (then`); jump(c, must); c.code.push('))') }
  if (max !== Infinity) { c.code.push(`(if (i32.ge_u (local.get ${count}) (i32.const ${max})) (then`); jump(c, out); c.code.push('))') }
  push(c, [get('$pos')], other)
  if (lazy) { jump(c, out); place(c, other); pop(c, ['$pos']) }
  if (mark !== null) c.code.push(`(local.set ${mark} (local.get $pos))`)
  if (min) {
    // (a round it must take may read nothing)
    if (mark !== null) jump(c, begin)
    place(c, must)
    if (mark !== null) { c.code.push(`(local.set ${mark} (i32.const -1))`); place(c, begin) }
  }
  if (kept.length) push(c, kept.map(get), undo)
  if (from !== null) c.code.push(`(local.set ${from} (local.get ${mark}))`)
  if (count !== null) c.code.push(`(local.set ${count} (i32.add (local.get ${count}) (i32.const 1)))`)
  resetCaptures(node, c)
  c.depth++
  emitNode(node, after, c)
  c.depth--
  if (from !== null) c.code.push(`(if (i32.eq (local.get $pos) (local.get ${from})) (then ${failing(c)}))`)
  jump(c, top)
  if (kept.length) { place(c, undo); pop(c, kept); c.code.push(failing(c)) }
  if (!lazy) { place(c, other); pop(c, ['$pos']) }
  place(c, out)
}

/** A lookaround: its body from here on, or, behind, back from here; one match of it is all there is, so the choices it made
 *  go when it ends. What it captured holds after a `(?=`, and nothing after a `(?!`. */
const emitLook = (node, c) => {
  const [op, body] = node, wanted = op === '(?=)' || op === '(?<=)', nested = oneWay(node, ANY, c), at = newLocal(c, 'look'), { back, depth, failLabel } = c
  if (!nested) needStack(c)
  c.code.push(`(local.set ${at} (local.get $pos))`)
  resetCaptures(body, c)
  c.back = op[2] === '<'; c.depth = 0
  if (nested) {
    const no = `$look_${c.labelId++}`
    if (!wanted) { c.code.push(`(block ${no}`); c.failLabel = no }
    emitNode(body, DONE, c)
    c.failLabel = failLabel
    if (!wanted) c.code.push(failing(c), ')')
  } else {
    const cut = newLocal(c, 'cut'), no = newLabel(c)
    c.code.push(`(local.set ${cut} (i32.sub (local.get $sp) (local.get $base)))`)
    if (!wanted) push(c, [], no)
    emitNode(body, DONE, c)
    c.code.push(`(local.set $sp (i32.add (local.get $base) (local.get ${cut})))`)
    if (!wanted) { c.code.push(failing(c)); place(c, no) }
  }
  c.back = back; c.depth = depth
  c.code.push(`(local.set $pos (local.get ${at}))`)
  if (!wanted) resetCaptures(body, c)
}

const either = (tests) => tests.length ? tests.reduce((a, b) => `(i32.or ${a} ${b})`) : '(i32.const 0)'
const rangeTest = ([lo, hi]) => lo === hi ? `(i32.eq (local.get $char) (i32.const ${lo}))`
  : `(i32.and (i32.ge_u (local.get $char) (i32.const ${lo})) (i32.le_u (local.get $char) (i32.const ${hi})))`
const codeOf = (ch, c) => c.unicode ? ch.codePointAt(0) : ch.charCodeAt(0)
const rangeOf = (lo, hi, c) => either((c.ignoreCase ? casesOf(lo, hi, c.unicode) : [[lo, hi]]).map(rangeTest))

const compileClassItem = (item, c) => {
  if (typeof item === 'string') return rangeOf(codeOf(item, c), codeOf(item, c), c)
  if (item[0] === '-') return rangeOf(codeOf(item[1], c), codeOf(item[2], c), c)
  const set = classTest(item[0][1].toLowerCase(), c)
  return item[0][1] < 'a' ? `(i32.eqz ${set})` : set
}

const compileClassN = (items, negated, c) => {
  c.code.push(`(if ${noChar(c)}`); emitFail(c); c.code.push(')')
  c.code.push(loadChar(c))
  const condition = either(items.map(i => compileClassItem(i, c)))
  const check = negated ? `(i32.eqz ${condition})` : condition
  c.code.push(`(if (i32.eqz ${check})`); emitFail(c); c.code.push(')')
  c.code.push(advanceChar(c))
}

const compileCharClassN = (cls, negated, c) => {
  c.code.push(`(if ${noChar(c)}`); emitFail(c); c.code.push(')')
  c.code.push(loadChar(c))
  const condition = classTest(cls, c)
  const check = negated ? condition : `(i32.eqz ${condition})`
  c.code.push(`(if ${check}`); emitFail(c); c.code.push(')')
  c.code.push(advanceChar(c))
}

const compileDot = c => {
  c.code.push(`(if ${noChar(c)}`); emitFail(c); c.code.push(')')
  if (c.unicode || !c.dotAll) c.code.push(loadChar(c))
  if (!c.dotAll) {
    c.code.push('(if (i32.or (i32.or (i32.eq (local.get $char) (i32.const 10)) (i32.eq (local.get $char) (i32.const 13))) (i32.or (i32.eq (local.get $char) (i32.const 8232)) (i32.eq (local.get $char) (i32.const 8233))))'); emitFail(c); c.code.push(')')
  }
  c.code.push(advanceChar(c))
}

// With the `m` flag `^` also matches after a LineTerminator and `$` also
// before one (22.2.2.4 Assertion: LF, CR, LS, PS); without it the anchors
// are the input's ends.
const LINE_TERMINATOR = u => `(i32.or (i32.or (i32.eq ${u} (i32.const 10)) (i32.eq ${u} (i32.const 13))) (i32.or (i32.eq ${u} (i32.const 0x2028)) (i32.eq ${u} (i32.const 0x2029))))`
const UNIT_AT = at => `(i32.load16_u (i32.add (local.get $str) (i32.shl ${at} (i32.const 1))))`
const compileAnchorStart = c => {
  if (c.multiline) {
    c.code.push(`(if (i32.and (i32.ne (local.get $pos) (i32.const 0)) (i32.eqz ${LINE_TERMINATOR(UNIT_AT('(i32.sub (local.get $pos) (i32.const 1))'))}))`)
    emitFail(c); c.code.push(')'); return
  }
  c.code.push('(if (i32.ne (local.get $pos) (i32.const 0))'); emitFail(c); c.code.push(')')
}

const compileAnchorEnd = c => {
  if (c.multiline) {
    c.code.push(`(if (i32.and (i32.ne (local.get $pos) (local.get $len)) (i32.eqz ${LINE_TERMINATOR(UNIT_AT('(local.get $pos)'))}))`)
    emitFail(c); c.code.push(')'); return
  }
  c.code.push('(if (i32.ne (local.get $pos) (local.get $len))'); emitFail(c); c.code.push(')')
}

/** A group: where `inner` begins and ends, in the order it is read. */
const compileCapture = (id, c, inner) => {
  c.code.push(`(local.set $g${id}_${c.back ? 'end' : 'start'} (local.get $pos))`)
  inner()
  c.code.push(`(local.set $g${id}_${c.back ? 'start' : 'end'} (local.get $pos))`)
  c.closed.add(id)
}

const compileWordBoundary = (negated, c) => {
  const isWord = classTest('w', c)
  c.code.push('(local.set $match (i32.const 0))')
  c.code.push('(if (i32.gt_u (local.get $pos) (i32.const 0))')
  c.code.push('(then')
  c.code.push('(local.set $char (i32.load16_u (i32.add (local.get $str) (i32.shl (i32.sub (local.get $pos) (i32.const 1)) (i32.const 1)))))')
  c.code.push(`(local.set $match ${isWord})`)
  c.code.push('))')
  c.code.push('(local.set $save (local.get $match))')
  c.code.push('(local.set $match (i32.const 0))')
  c.code.push('(if (i32.lt_u (local.get $pos) (local.get $len))')
  c.code.push('(then')
  c.code.push(LOAD_CHAR)
  c.code.push(`(local.set $match ${isWord})`)
  c.code.push('))')
  c.code.push('(local.set $match (i32.xor (local.get $save) (local.get $match)))')
  if (negated) c.code.push('(if (local.get $match)')
  else c.code.push('(if (i32.eqz (local.get $match))')
  emitFail(c); c.code.push(')')
}

const compileBackref = (n, c) => {
  if (!c.closed.has(n)) return   // a group not yet matched here has captured nothing, which matches nothing (22.2.2.9.2)
  const sL = `$g${n}_start`, eL = `$g${n}_end`
  const loopL = `$backref_${c.labelId++}`, endL = `$backref_end_${c.labelId++}`
  const iL = `$br_i_${c.labelId++}`, uL = `$br_u_${c.labelId++}`
  c.locals.unshift(`(local ${iL} i32)`, `(local ${uL} i32)`)
  c.code.push(`(local.set ${iL} (local.get ${sL}))`)
  const width = `(i32.sub (local.get ${eL}) (local.get ${sL}))`, toStart = `(local.set $pos (i32.sub (local.get $pos) ${width}))`
  if (c.back) { c.code.push(`(if (i32.lt_u (local.get $pos) ${width})`); emitFail(c); c.code.push(')', toStart) }
  c.code.push(`(block ${endL}`); c.code.push(`(loop ${loopL}`)
  c.code.push(`(br_if ${endL} (i32.ge_u (local.get ${iL}) (local.get ${eL})))`)
  c.code.push('(if (i32.ge_u (local.get $pos) (local.get $len))'); emitFail(c); c.code.push(')')
  c.code.push(`(local.set $char (i32.load16_u (i32.add (local.get $str) (i32.shl (local.get ${iL}) (i32.const 1)))))`)
  c.code.push(`(local.set ${uL} (i32.load16_u (i32.add (local.get $str) (i32.shl (local.get $pos) (i32.const 1)))))`)
  if (c.ignoreCase) {
    // (the same unit, or a letter of ASCII's in the other case)
    c.code.push(`(if (i32.and (i32.ne (local.get $char) (local.get ${uL})) (i32.or (i32.ne (i32.xor (local.get $char) (local.get ${uL})) (i32.const 32)) (i32.ge_u (i32.sub (i32.or (local.get $char) (i32.const 32)) (i32.const 97)) (i32.const 26))))`)
  } else {
    c.code.push(`(if (i32.ne (local.get $char) (local.get ${uL}))`)
  }
  emitFail(c); c.code.push(')')
  c.code.push(`(local.set ${iL} (i32.add (local.get ${iL}) (i32.const 1)))`)
  c.code.push('(local.set $pos (i32.add (local.get $pos) (i32.const 1)))')
  c.code.push(`(br ${loopL})`); c.code.push(')'); c.code.push(')')
  if (c.back) c.code.push(toStart)
}

/** The least characters a node reads. */
const patternMinLen = node => {
  if (isChar(node)) return 1
  const op = node[0], q = boundsOf(node)
  if (q) return q.min * patternMinLen(node[1])
  if (op === 'seq') return node.slice(1).reduce((n, x) => n + patternMinLen(x), 0)
  if (op === '|') return Math.min(...node.slice(1).map(patternMinLen))
  return op === '()' || op === '(?:)' ? patternMinLen(node[1]) : 0
}


// === Module init ===

export default (ctx) => {
  deps({
    __str_to_buf: ['__str_length', '__char_at'],
    __regexp_escape: ['__to_str', '__str_length', '__char_at', '__alloc', '__mkptr', '__sso_norm'],
  })

  // RegExp.escape (ES2025) — escape a string for literal use inside a pattern.
  // Spec character sets.
  // and pass through; the spec's astral/whitespace \u-escapes don't arise in a
  // byte-wise engine): SyntaxCharacter+`/` get a backslash; t/n/v/f/r their
  // control escape; other punctuators + space `\xHH` (lowercase); an ASCII
  // alnum FIRST char `\xHH` (so concatenating into a pattern can't fuse with a
  // preceding token). Worst case 4 bytes per input byte.
  const or = (tests) => tests.length === 1 ? tests[0] : `(i32.or ${tests[0]} ${or(tests.slice(1))})`
  const eqAny = (codes) => or(codes.map(n => `(i32.eq (local.get $c) (i32.const ${n}))`))
  const SYNTAX = [94, 36, 92, 46, 42, 43, 63, 40, 41, 91, 93, 123, 125, 124, 47]  // ^$\.*+?()[]{}| /
  const CTRL = [[9, 116], [10, 110], [11, 118], [12, 102], [13, 114]]              // \t \n \v \f \r
  const HEXED = [44, 45, 61, 60, 62, 35, 38, 33, 37, 58, 59, 64, 126, 39, 96, 34, 32, 160]  // ,-=<>#&!%:;@~'`" SP
  const alnum = `(i32.or (i32.or
      (i32.and (i32.ge_u (local.get $c) (i32.const 65)) (i32.le_u (local.get $c) (i32.const 90)))
      (i32.and (i32.ge_u (local.get $c) (i32.const 97)) (i32.le_u (local.get $c) (i32.const 122))))
      (i32.and (i32.ge_u (local.get $c) (i32.const 48)) (i32.le_u (local.get $c) (i32.const 57))))`
  // \xHH writer (lowercase hex): "\\x" + hi + lo
  const hexOut = `
        (i32.store16 (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 1))) (i32.const 92))
        (i32.store16 (i32.add (local.get $out) (i32.shl (i32.add (local.get $j) (i32.const 1)) (i32.const 1))) (i32.const 120))
        (local.set $hi (i32.shr_u (local.get $c) (i32.const 4)))
        (local.set $lo (i32.and (local.get $c) (i32.const 15)))
        (i32.store16 (i32.add (local.get $out) (i32.shl (i32.add (local.get $j) (i32.const 2)) (i32.const 1))) (i32.add (local.get $hi) (select (i32.const 87) (i32.const 48) (i32.gt_u (local.get $hi) (i32.const 9)))))
        (i32.store16 (i32.add (local.get $out) (i32.shl (i32.add (local.get $j) (i32.const 3)) (i32.const 1))) (i32.add (local.get $lo) (select (i32.const 87) (i32.const 48) (i32.gt_u (local.get $lo) (i32.const 9)))))
        (local.set $j (i32.add (local.get $j) (i32.const 4)))`
  const ctrlArms = CTRL.map(([code, esc]) => `
    (if (i32.eq (local.get $c) (i32.const ${code})) (then
        (i32.store16 (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 1))) (i32.const 92))
        (i32.store16 (i32.add (local.get $out) (i32.shl (i32.add (local.get $j) (i32.const 1)) (i32.const 1))) (i32.const ${esc}))
        (local.set $j (i32.add (local.get $j) (i32.const 2)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)))`).join('')
  ctx.core.stdlib['__regexp_escape'] = `(func $__regexp_escape (param $val i64) (result f64)
  (local $str i64) (local $slen i32) (local $base i32) (local $out i32)
  (local $i i32) (local $j i32) (local $c i32) (local $hi i32) (local $lo i32)
  (local.set $str (call $__to_str (local.get $val)))
  (local.set $slen (call $__str_length (local.get $str)))
  (if (i32.eqz (local.get $slen))
    (then (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${LAYOUT.SSO_BIT}) (i32.const 0)))))
  (local.set $base (call $__alloc (i32.add (i32.const 4) (i32.mul (local.get $slen) (i32.const 12)))))
  (local.set $out (i32.add (local.get $base) (i32.const 4)))
  (block $done (loop $loop
    (br_if $done (i32.ge_u (local.get $i) (local.get $slen)))
    (local.set $c (call $__char_at (local.get $str) (local.get $i)))
    ;; first char alnum → \\xHH
    (if (i32.and (i32.eqz (local.get $i)) ${alnum}) (then
        ${hexOut}
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)))
    ;; syntax chars + '/' → backslash-prefixed
    (if ${eqAny(SYNTAX)} (then
        (i32.store16 (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 1))) (i32.const 92))
        (i32.store16 (i32.add (local.get $out) (i32.shl (i32.add (local.get $j) (i32.const 1)) (i32.const 1))) (local.get $c))
        (local.set $j (i32.add (local.get $j) (i32.const 2)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)))
    ;; control escapes${ctrlArms}
    ;; other punctuators + space → \\xHH
    (if ${eqAny(HEXED)} (then
        ${hexOut}
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)))
    ;; Unicode whitespace and isolated surrogates require \\uXXXX escapes.
    (if (i32.eq (i32.and (local.get $c) (i32.const 0xFC00)) (i32.const 0xD800))
      (then
        (if (i32.and (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $slen))
              (i32.eq (i32.and (call $__char_at (local.get $str) (i32.add (local.get $i) (i32.const 1))) (i32.const 0xFC00)) (i32.const 0xDC00)))
          (then
            (i32.store16 (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 1))) (local.get $c))
            (i32.store16 offset=2 (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 1)))
              (call $__char_at (local.get $str) (i32.add (local.get $i) (i32.const 1))))
            (local.set $i (i32.add (local.get $i) (i32.const 2)))
            (local.set $j (i32.add (local.get $j) (i32.const 2))) (br $loop)))))
    (if (i32.or (i32.eq (i32.and (local.get $c) (i32.const 0xF800)) (i32.const 0xD800))
          (i32.or (i32.lt_u (i32.sub (local.get $c) (i32.const 0x2000)) (i32.const 11))
            ${eqAny([0xA0,0x1680,0x2028,0x2029,0x202F,0x205F,0x3000,0xFEFF])}))
      (then
        (i32.store16 (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 1))) (i32.const 92))
        (i32.store16 offset=2 (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 1))) (i32.const 117))
        ${[12,8,4,0].map((shift,k) => `(local.set $lo (i32.and (i32.shr_u (local.get $c) (i32.const ${shift})) (i32.const 15)))
        (i32.store16 offset=${4+k*2} (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 1)))
          (i32.add (local.get $lo) (select (i32.const 87) (i32.const 48) (i32.gt_u (local.get $lo) (i32.const 9)))))`).join('\n')}
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (local.set $j (i32.add (local.get $j) (i32.const 6))) (br $loop)))
    ;; passthrough
    (i32.store16 (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 1))) (local.get $c))
    (local.set $j (i32.add (local.get $j) (i32.const 1)))
    (local.set $i (i32.add (local.get $i) (i32.const 1)))
    (br $loop)))
  (i32.store (local.get $base) (local.get $j))
  (call $__sso_norm (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (local.get $out))))`
  ctx.core.emit['RegExp.escape'] = (value) => {
    inc('__regexp_escape')
    return typed(['call', '$__regexp_escape',
      value === undefined ? ['i64.const', UNDEF_NAN] : asI64(emit(value))], 'f64')
  }

  ctx.runtime.regex = { count: 0, vars: new Map(), open: new Set(), compiled: new Map(), groups: new Map(), groupNames: new Map() }
  // `name` holds the literal `re`. A name stored a second, other literal holds neither for
  // good (`open`): its methods have no expression to compile, and the compile says so
  // where one is called, where it used to run the literal registered last.
  ctx.runtime.regex.hold = (name, re) => {
    const r = ctx.runtime.regex
    if (r.open.has(name)) return
    const was = r.vars.get(name)
    if (was === undefined) { r.vars.set(name, re); return }
    if (was[1] === re[1] && (was[2] ?? '') === (re[2] ?? '')) return
    r.leave(name)
  }
  /** The literal an expression is, or a name is known to hold: the program's, or a temporary of the function emitted. */
  ctx.runtime.regex.literalOf = (e) => Array.isArray(e) ? e[0] === '//' ? e : null
    : typeof e === 'string' ? ctx.func.heldRegexes?.get(e) ?? ctx.runtime.regex.vars.get(e) ?? null : null
  ctx.runtime.regex.leave = (name) => {
    ctx.runtime.regex.vars.delete(name)
    ctx.runtime.regex.open.add(name)
  }

  // SSO → heap normalizer: returns data offset (i32) for direct byte access.
  // Heap STRING: aux bit SSO_BIT is 0 → offset already points at bytes.
  // SSO STRING:  aux bit SSO_BIT is 1 → bytes are packed in offset; spill to heap.
  ctx.core.stdlib['__str_to_buf'] = `(func $__str_to_buf (param $ptr i64) (result i32)
    (local $aux i32) (local $off i32) (local $len i32) (local $buf i32) (local $i i32)
    (local.set $aux (call $__ptr_aux (local.get $ptr)))
    (if (i32.eqz (i32.and (local.get $aux) (i32.const ${LAYOUT.SSO_BIT})))
      (then (return (call $__ptr_offset (local.get $ptr)))))
    (local.set $off (call $__ptr_offset (local.get $ptr)))
    (local.set $len (i32.and (i32.shr_u (local.get $aux) (i32.const 10)) (i32.const 7)))
    (local.set $buf (call $__alloc (i32.shl (local.get $len) (i32.const 1))))
    (local.set $i (i32.const 0))
    (block $done (loop $next
      (br_if $done (i32.ge_u (local.get $i) (local.get $len)))
      ;; 7-bit ASCII SSO: char i at payload bit i*7 (read from the full i64 ptr; chars 4-5 span aux).
      (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 1))) (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7))) (i64.const 0x7f))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    (local.get $buf))`

  /** Compile regex pattern to WASM function, return regex ID */
  ctx.core.stdlib.__regex_step = `(func $__regex_step (param $off i32) (param $len i32) (param $at i32) (result i32)
    (local.set $off (i32.add (local.get $off) (i32.shl (local.get $at) (i32.const 1))))
    (local.set $at (i32.add (local.get $at) (i32.const 1)))
    (if (i32.lt_s (local.get $at) (local.get $len))
      (then (local.set $at (i32.add (local.get $at) (i32.and
        (i32.eq (i32.and (i32.load16_u (local.get $off)) (i32.const 0xFC00)) (i32.const 0xD800))
        (i32.eq (i32.and (i32.load16_u offset=2 (local.get $off)) (i32.const 0xFC00)) (i32.const 0xDC00)))))))
    (local.get $at))`
  // The matcher's stack in shared memory, where the space past the heap is every thread's: `$size` more bytes over `$sp`,
  // in a block past twice as large that takes the old one's content.
  ctx.core.stdlib.__re_more = `(func $__re_more (param $sp i32) (param $size i32) (result i32)
    (local $used i32) (local $room i32) (local $to i32)
    (local.set $used (i32.sub (local.get $sp) (global.get $__re_stack)))
    (local.set $room (i32.add (i32.shl (i32.sub (global.get $__re_limit) (global.get $__re_stack)) (i32.const 1)) (i32.add (local.get $size) (i32.const 4096))))
    (local.set $to (call $__alloc (local.get $room)))
    (memory.copy (local.get $to) (global.get $__re_stack) (local.get $used))
    (global.set $__re_stack (local.get $to))
    (global.set $__re_limit (i32.add (local.get $to) (local.get $room)))
    (i32.add (local.get $to) (local.get $used)))`
  const compileRegexToStdlib = (pattern, flags) => {
    const key = pattern + ':' + (flags || '')
    if (ctx.runtime.regex.compiled.has(key)) return ctx.runtime.regex.compiled.get(key)
    const id = ctx.runtime.regex.count++
    const ast = parseRegex(pattern, flags)
    const funcName = `__regex_${id}`
    // Reserve mutable globals for capture group start/end (shared across regexes by index)
    for (let i = 1; i <= (ast.groups || 0); i++) {
      if (!ctx.scope.globals.has(`__re_g${i}_start`)) {
        declGlobal(`__re_g${i}_start`, 'i32', -1)
        declGlobal(`__re_g${i}_end`, 'i32', -1)
      }
    }
    ctx.runtime.regex.groups.set(id, ast.groups || 0)
    ctx.runtime.regex.groupNames.set(id, collectGroupNames(ast))
    ctx.core.stdlib[funcName] = compileRegex(ast, funcName, !!ctx.memory.shared)
    if (ctx.memory.shared && ctx.core.stdlib[funcName].includes('$__re_stack')) { declGlobal('__re_stack', 'i32', 0); declGlobal('__re_limit', 'i32', 0) }

    // The next match at `$pos` or past it (a sticky pattern: at it alone): where it begins and ends, -1 both where there
    // is none. Every method walks its matches with it.
    const unicode = fullUnicode(flags || '')
    ctx.core.stdlib[`__regex_next_${id}`] = `(func $__regex_next_${id} (param $off i32) (param $len i32) (param $pos i32) (result i32 i32)
      (local $end i32)
      (block $none (loop $on
        (br_if $none (i32.gt_s (local.get $pos) (local.get $len)))
        (local.set $end (call $${funcName} (local.get $off) (local.get $len) (local.get $pos)))
        (if (i32.ge_s (local.get $end) (i32.const 0)) (then (return (local.get $pos) (local.get $end))))
        ${(flags || '').includes('y') ? '' : `(local.set $pos ${stepWat(unicode, '(local.get $pos)')}) (br $on)`}))
      (i32.const -1) (i32.const -1))`
    ctx.core.stdlib[`__regex_search_${id}`] = `(func $__regex_search_${id} (param $str i64) (param $pos i32) (result i32 i32)
      (call $__regex_next_${id} (call $__str_to_buf (local.get $str)) (call $__str_length (local.get $str)) (local.get $pos)))`

    if (unicode) inc('__regex_step')
    inc(funcName, `__regex_next_${id}`, `__regex_search_${id}`, '__str_to_buf', '__str_length')
    ctx.runtime.regex.compiled.set(key, id)
    return id
  }

  /** Resolve regex ID from AST node (inline regex or variable) */
  const resolveRegex = (obj) => {
    const re = regexAstOf(obj)
    return re && compileRegexToStdlib(re[1], re[2])
  }


  // Matcher code is shared by pattern; every evaluated literal owns fresh state.
  const regexSid = (pattern, flags = '') => {
    const sid = ctx.schema.register(['lastIndex'], 'RegExp:' + JSON.stringify([pattern, flags]))
    ctx.schema.regexSids.set(sid, [pattern, flags])
    ctx.schema.hidden.set(ctx.schema.list[sid], new Set(['lastIndex']))
    ctx.schema.hiddenViews = true
    return sid
  }
  // An instance whose text only the run knows, of one layout however many they are: `jz:regexp` (src/std/regexp.js) reads
  // the text and walks what it read.
  const madeSid = () => {
    const sid = ctx.schema.register(MADE_SLOTS, 'RegExp:null')
    ctx.schema.regexSids.set(sid, [null, null])
    ctx.schema.hidden.set(ctx.schema.list[sid], new Set(MADE_SLOTS))
    ctx.schema.hiddenViews = true
    return sid
  }
  ctx.core.emit['__re_make'] = (...slots) => {
    const out = allocPtr({ type: PTR.OBJECT, aux: madeSid(), len: 0, cap: MADE_SLOTS.length, stride: 8, tag: 'regex' })
    const values = slots.map(v => { const l = temp('rmk'); return [l, ['local.set', `$${l}`, storedValue(v)]] })
    return typed(['block', ['result', 'f64'], ...values.map(([, hold]) => hold), out.init,
      ['f64.store', ['local.get', `$${out.local}`], ['f64.const', 0]],
      ...values.map(([l], i) => ['f64.store', `offset=${8 * (i + 1)}`, ['local.get', `$${out.local}`], ['local.get', `$${l}`]]), out.ptr], 'f64')
  }
  // the unit at `i` of the units at `at`
  ctx.core.emit['__re_unit'] = (at, i) => typed(['i32.load16_u', ['i32.add', asI32(emit(at)), ['i32.shl', asI32(emit(i)), ['i32.const', 1]]]], 'i32')
  // A regex is an OBJECT of one of the literals' layouts: its pointer's high
  // word, less the layout bits, is an OBJECT's, and a jump table over the
  // layout ids answers which are a literal's, in constant time however many
  // literals the program holds (a test per literal was paid by every dynamic
  // store and missed read, `__regex_prop`, and every string conversion).
  ctx.core.stdlib.__is_regexp = () => {
    const sids = [...ctx.schema.regexSids.keys()]
    if (!sids.length) return `(func $__is_regexp (param $v i64) (result i32) (i32.const 0))`
    if (sids.length === 1) return `(func $__is_regexp (param $v i64) (result i32)
      (i64.eq (i64.and (local.get $v) (i64.const ${OBJECT_SCHEMA_HI_MASK})) (i64.const ${objectSchemaGuardHex(sids[0])})))`
    const lo = Math.min(...sids), hi = Math.max(...sids), set = new Set(sids), labels = []
    for (let sid = lo; sid <= hi; sid++) labels.push(set.has(sid) ? '$yes' : '$no')
    return `(func $__is_regexp (param $v i64) (result i32) (local $hi i32)
      (local.set $hi (i32.wrap_i64 (i64.shr_u (local.get $v) (i64.const 32))))
      (if (i32.ne (i32.and (local.get $hi) (i32.const ${~LAYOUT.AUX_MASK})) (i32.const ${encodePtrHi(PTR.OBJECT, 0) | 0}))
        (then (return (i32.const 0))))
      (block $yes
        (block $no
          (br_table ${labels.join(' ')} $no (i32.sub (i32.and (local.get $hi) (i32.const ${LAYOUT.AUX_MASK})) (i32.const ${lo}))))
        (return (i32.const 0)))
      (i32.const 1))`
  }

  // Regex literal: ['//','pattern','flags?'] → compile + fresh OBJECT instance.
  // Immutable prototype getters are shared by direct and computed reads.
  // Own fields still use the ordinary schema/sidecar path first.
  const flagProps = REGEX_FLAG_PROPS
  const flagString = flags => [...'dgimsuvy'].filter(c => flags.includes(c)).join('')
  const sourceString = pattern => {
    let out = '', inClass = false   // (a slash needs no escape in a class)
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern[i]
      if (c === '\\' && i + 1 < pattern.length) { out += c + pattern[++i]; continue }
      if (c === '[') inClass = true; else if (c === ']') inClass = false
      out += c === '/' && !inClass ? '\\/' : c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\u2028' ? '\\u2028' : c === '\u2029' ? '\\u2029' : c
    }
    return out || '(?:)'
  }
  const madeSlot = (name) => `(i64.load offset=${8 * MADE_SLOTS.indexOf(name)} (i32.wrap_i64 (local.get $obj)))`
  const indexOf = (text, flag) => `(call $__str_indexof ${text} ${stringWat(flag)} (i32.const 0))`
  const hasMade = () => [...ctx.schema.regexSids.values()].some(([pattern]) => pattern === null)
  const stringWat = value => print(asI64(emit(['str', value])))
  const sidTest = sid => `(i64.eq (i64.and (local.get $obj) (i64.const ${OBJECT_SCHEMA_HI_MASK})) (i64.const ${objectSchemaGuardHex(sid)}))`
  deps({ __regex_prop: () => ['__is_regexp', '__str_eq', '__is_str_key', ...(hasMade() ? ['__str_indexof'] : [])], __regex_string: () => hasMade() ? ['__str_concat_raw_fresh'] : [], __throw_regex_readonly: ['__alloc_hdr', '__mkptr'] })
  ctx.core.stdlib.__throw_regex_readonly = () => throwErrorWat(ctx, '__throw_regex_readonly', 'TypeError', 'Cannot set a getter-only RegExp property')
  // Every dynamic store and missed read asks; a receiver of another layout
  // (the common one) answers by its tag and schema bits before the key is read.
  ctx.core.stdlib.__regex_prop = () => `(func $__regex_prop (param $obj i64) (param $key i64) (result i64)
    (if (i32.eqz (call $__is_regexp (local.get $obj))) (then (return (i64.const ${TOMB_NAN}))))
    (if (i32.eqz (call $__is_str_key (local.get $key))) (then (return (i64.const ${TOMB_NAN}))))
    ${[...ctx.schema.regexSids].map(([sid, [pattern, flags]]) => `(if ${sidTest(sid)} (then
      ${(pattern === null ? [['source', madeSlot(' source')], ['flags', madeSlot(' flags')], ...flagProps.map(([key, flag]) => [key, `(select (i64.const ${TRUE_NAN}) (i64.const ${FALSE_NAN}) (i32.ge_s ${indexOf(madeSlot(' flags'), flag)} (i32.const 0)))`])]
        : [['source', stringWat(sourceString(pattern))], ['flags', stringWat(flagString(flags))], ...flagProps.map(([key, flag]) => [key, `(i64.const ${flags.includes(flag) ? TRUE_NAN : FALSE_NAN})`])]).map(([key, value]) =>
        `(if (call $__str_eq (local.get $key) ${stringWat(key)}) (then (return ${value})))`).join('\n')}))`).join('\n')}
    (i64.const ${TOMB_NAN}))`
  ctx.core.stdlib.__regex_string = () => `(func $__regex_string (param $obj i64) (result i64)
    ${[...ctx.schema.regexSids].map(([sid, [pattern, flags]]) => `(if ${sidTest(sid)} (then (return ${pattern === null ? [stringWat('/'), madeSlot(' source'), stringWat('/'), madeSlot(' flags')].reduce((a, b) => `(i64.reinterpret_f64 (call $__str_concat_raw_fresh ${a} ${b}))`)
      : stringWat('/' + sourceString(pattern) + '/' + flagString(flags))})))`).join('\n')}
    (i64.const ${TOMB_NAN}))`
  ctx.core.emit['//'] = (pattern, flags) => {
    compileRegexToStdlib(pattern, flags)
    const out = allocPtr({type: PTR.OBJECT, aux: regexSid(pattern, flags), len: 0, cap: 1, stride: 8, tag: 'regex'})
    return typed(['block', ['result','f64'], out.init,
      ['f64.store', ['local.get', `$${out.local}`], ['f64.const', 0]], out.ptr], 'f64')
  }

  // ToLength(Get(R, "lastIndex")) at exec time: the instance slot
  // holds whatever the program wrote (its own identity survives a read back),
  // converted once here — a number directly, anything else through ToNumber —
  // and clamped to [0, INT32_MAX] so a past-the-end cursor fails the search.
  const lastIndexRead = (receiver) => {
    if (!receiver) return ['i32.const', 0]
    ctx.module.include('number')
    inc('__to_num')
    const t = temp('rli'), get = ['local.get', `$${t}`]
    return ['i32.trunc_sat_f64_s', ['f64.min', ['f64.max', ['f64.const', 0],
      ['block', ['result', 'f64'],
        ['local.set', `$${t}`, ['f64.load', ['i32.wrap_i64', ['i64.reinterpret_f64', receiver]]]],
        ['if', ['result', 'f64'], ['f64.eq', get, get], ['then', get], ['else', ['call', '$__to_num', ['i64.reinterpret_f64', get]]]]]],
      ['f64.const', 2147483647]]]
  }
  // Matcher updates store a Number, never an arena reference. As for any
  // numeric OBJECT field store, no durable snapshot or escape log is needed.
  const lastIndexSet = (receiver, value) => receiver
    ? ctx.abi.object.ops.store(['i32.wrap_i64', ['i64.reinterpret_f64', receiver]], 0, value)
    : ['nop']

  // A pattern no one literal is known for (regex/held.js)
  const held = heldPatterns({ text: stringWat, matcherOf: (pattern, flags) => {
    const id = compileRegexToStdlib(pattern, flags)
    return { id, groups: ctx.runtime.regex.groups.get(id) || 0, names: ctx.runtime.regex.groupNames.get(id) || [] }
  } })
  const globalOf = (re) => { inc('__rx_global'); return ['call', '$__rx_global', re] }
  const subject = (str) => asI64(emit(callNode('String', str ?? [, undefined])))
  /** `str.method(search, …rest)` where no one literal gives the pattern: `over(s, re, …rest)`, `s` and `re` the bits of
   *  the string and the instance, and `text(str, search, …rest)`, the method over any other value; the run tells which
   *  where the summary cannot. */
  const byValue = (str, search, rest, over, text) => {
    const view = ctx.summary?.at(ctx.func.current), k = search === undefined ? K.NONE : view?.kindOfExpr(search)
    if (!ctx.module.demanded.has('regex') || k != null && !hasTag(k, K.REGEX)) return text(str, search, ...rest)
    if (k != null && tagOf(core(k)) === K.REGEX && !isNullable(k)) return over(asI64(emit(str)), asI64(emit(search)), ...rest)
    inc('__is_regexp')
    const named = [], keep = (node) => {
      if (node === undefined || Array.isArray(node) && node[0] === 'str') return node
      const name = temp('rxv')
      named.push([name, ['local.set', `$${name}`, storedValue(node)]])
      view?.alias(name, node)
      return name
    }
    const [s, re, ...args] = [str, search, ...rest].map(keep), bits = (kept) => Array.isArray(kept) ? asI64(emit(kept)) : textOf(kept)
    try {
      return typed(['block', ['result', 'f64'], ...named.map(([, hold]) => hold),
        ['if', ['result', 'f64'], ['call', '$__is_regexp', bits(re)],
          ['then', asF64(over(bits(s), bits(re), ...args))],
          ['else', asF64(text(s, re, ...args))]]], 'f64')
    } finally { for (const [name] of named) view?.unalias(name) }
  }

  // regex.test(str) → search, return 1/0
  ctx.core.emit['.regex:test'] = (obj, str) => {
    const id = resolveRegex(obj)
    if (id == null) return held('__rx_test', asI64(emit(obj)), subject(str))
    const r = Array.isArray(obj) && obj[0] === '//' ? null : temp('rrecv'), recv = r ? ['local.get', `$${r}`] : null
    const s = temp('rt'), mstart = tempI32('rms'), mend = tempI32('rme')
    const flags = flagsOf(obj)
    if (flags.includes('g') || flags.includes('y')) {
      // RegExpBuiltinExec: search from lastIndex, advance it on a match, reset it on a miss.
      return typed(['block', ['result', 'f64'],
        ...(r ? [['local.set', `$${r}`, asF64(emit(obj))]] : []),
        ['local.set', `$${s}`, asF64(emit(callNode('String', str ?? [, undefined])))],
        ['local.set', `$${mstart}`, ['local.set', `$${mend}`,
          ['call', `$__regex_search_${id}`, ['i64.reinterpret_f64', ['local.get', `$${s}`]], lastIndexRead(recv)]]],
        ['if', ['result', 'f64'], ['i32.lt_s', ['local.get', `$${mstart}`], ['i32.const', 0]],
          ['then', lastIndexSet(recv, ['f64.const', 0]), ['f64.const', 0]],
          ['else', lastIndexSet(recv, ['f64.convert_i32_s', ['local.get', `$${mend}`]]), ['f64.const', 1]]]], 'f64')
    }
    return typed(['block', ['result', 'f64'],
      ...(r ? [['local.set', `$${r}`, asF64(emit(obj))]] : []),
      ['local.set', `$${s}`, asF64(emit(callNode('String', str ?? [, undefined])))],
      ['drop', lastIndexRead(recv)],
      ['local.set', `$${mstart}`, ['local.set', `$${mend}`,
        ['call', `$__regex_search_${id}`, ['i64.reinterpret_f64', ['local.get', `$${s}`]], ['i32.const', 0]]]],
      // search returns (start, end) multi-value; capture both
      ['if', ['result', 'f64'], ['i32.ge_s', ['local.get', `$${mstart}`], ['i32.const', 0]],
        ['then', ['f64.const', 1]],
        ['else', ['f64.const', 0]]]], 'f64')
  }

  // regex.exec(str) → [match_text, cap1, ...] array or null.
  // Mirrors JS: returns null (NULL_NAN) on no-match so `!== null` and while-loop idioms work.
  // For /g (and /y) regexes: stateful — reads lastIndex, advances on match, resets on miss.
  ctx.core.emit['.regex:exec'] = (obj, str) => {
    const id = resolveRegex(obj)
    if (id == null) return held('__rx_exec', asI64(emit(obj)), subject(str))
    const nGroups = ctx.runtime.regex.groups.get(id) || 0
    const groupNames = ctx.runtime.regex.groupNames.get(id) || []
    const flags = flagsOf(obj)
    const isGlobal = flags.includes('g') || flags.includes('y')
    const r = Array.isArray(obj) && obj[0] === '//' ? null : temp('rrecv'), recv = r ? ['local.get', `$${r}`] : null
    const s = temp('re'), ms = tempI32('rems'), me = tempI32('reme')
    const nullIR = ['f64.const', `nan:${NULL_NAN}`]
    if (isGlobal) {
      // Stateful path: read lastIndex, search from there, update/reset lastIndex.
      return typed(['block', ['result', 'f64'],
        ...(r ? [['local.set', `$${r}`, asF64(emit(obj))]] : []),
        ['local.set', `$${s}`, asF64(emit(callNode('String', str ?? [, undefined])))],
        ['local.set', `$${ms}`, ['local.set', `$${me}`,
          ['call', `$__regex_search_${id}`, ['i64.reinterpret_f64', ['local.get', `$${s}`]], lastIndexRead(recv)]]],
        ['if', ['result', 'f64'], ['i32.lt_s', ['local.get', `$${ms}`], ['i32.const', 0]],
          // no match — reset lastIndex, return null
          ['then', lastIndexSet(recv, ['f64.const', 0]), nullIR],
          // lastIndex is the end of the match, including a zero-length match.
          ['else',
            lastIndexSet(recv, ['f64.convert_i32_s', ['local.get', `$${me}`]]),
            buildMatchArr(s, ms, me, nGroups, groupNames)]]], 'f64')
    }
    return typed(['block', ['result', 'f64'],
      ...(r ? [['local.set', `$${r}`, asF64(emit(obj))]] : []),
      ['local.set', `$${s}`, asF64(emit(callNode('String', str ?? [, undefined])))],
      ['drop', lastIndexRead(recv)],
      ['local.set', `$${ms}`, ['local.set', `$${me}`,
        ['call', `$__regex_search_${id}`, ['i64.reinterpret_f64', ['local.get', `$${s}`]], ['i32.const', 0]]]],
      ['if', ['result', 'f64'], ['i32.lt_s', ['local.get', `$${ms}`], ['i32.const', 0]],
        ['then', nullIR],
        ['else', buildMatchArr(s, ms, me, nGroups, groupNames)]]], 'f64')
  }

  // === Regex instance properties ===
  // The compiled matcher identity stays in the literal AST; pattern + flags live there
  // (`['//', pattern, flags]`) or in the regex-var table. Immutable metadata
  // resolves at compile time; lastIndex always reads the actual receiver. Routed by the `.regex:<prop>` dispatch
  // added to core's `.` handler — registered with arity ≤ 1 (receiver only).

  /** Resolve a regex-typed operand to its `['//', pattern, flags]` literal AST. */
  const regexAstOf = ctx.runtime.regex.literalOf
  const flagsOf = (obj) => { const a = regexAstOf(obj); return (a && a[2]) || '' }

  // A direct literal's metadata has no observable instance; other receivers
  // are evaluated once, and unknown pattern identities use the same runtime
  // getter as a computed property read.
  const getter = (prop, valueOf) => registerGetter(`.regex:${prop}`, obj => {
    const ast = regexAstOf(obj)
    if (!ast) {
      inc('__regex_prop')
      return typed(['f64.reinterpret_i64', ['call', '$__regex_prop', asI64(emit(obj)), asI64(emit(['str', prop]))]], 'f64')
    }
    const value = valueOf(ast)
    const ir = typeof value === 'string' ? asF64(emit(['str', value])) : (value ? TRUE_IR : FALSE_IR).slice()
    return typed(Array.isArray(obj) && obj[0] === '//' ? ir
      : ['block', ['result', 'f64'], ['drop', asF64(emit(obj))], ir], 'f64')
  })
  getter('source', ast => sourceString(ast[1]))
  getter('flags', ast => flagString(ast[2] || ''))
  for (const [prop, ch] of flagProps) getter(prop, ast => (ast[2] || '').includes(ch))
  ctx.core.emit['.regex:toString'] = obj => {
    if (Array.isArray(obj) && obj[0] === '//') return emit(['str', '/' + sourceString(obj[1]) + '/' + flagString(obj[2] || '')])
    inc('__regex_string')
    return typed(['f64.reinterpret_i64', ['call', '$__regex_string', asI64(emit(obj))]], 'f64')
  }
  // lastIndex is the instance's ordinary, non-enumerable own slot.
  registerGetter('.regex:lastIndex', obj => Array.isArray(obj) && obj[0] === '//'
    ? typed(['f64.const', 0], 'f64') : typed(['f64.load', ['i32.wrap_i64', asI64(emit(obj))]], 'f64'))

  // The pattern `search` of a string method: its matcher, what it captures and what its flags ask.
  const patternOf = (search, id) => {
    const flags = flagsOf(search)
    return { id, groups: ctx.runtime.regex.groups.get(id) || 0, names: ctx.runtime.regex.groupNames.get(id) || [], global: flags.includes('g'), sticky: flags.includes('y'), unicode: fullUnicode(flags) }
  }
  const get = (name) => ['local.get', `$${name}`], textOf = (name) => ['i64.reinterpret_f64', get(name)]
  const isLiteral = (node) => Array.isArray(node) && node[0] === '//'
  // The instance a method reads or moves the cursor of: held in a local before the string is walked, none for a literal.
  const holdPattern = (search) => {
    if (isLiteral(search)) return { recv: null, hold: [] }
    const r = temp('rrecv')
    return { recv: get(r), hold: [['local.set', `$${r}`, asF64(emit(search))]] }
  }
  /** The matches of the pattern `m` in the string held by `s` from `from` on, one alone where `once`: `body(at, end)`
   *  runs for each, its captures in the matcher's globals. */
  const eachMatch = (m, s, from, body, once = false) => {
    inc('__str_to_buf', '__str_length')
    const off = tempI32('rmo'), len = tempI32('rml'), pos = tempI32('rmp'), at = tempI32('rma'), end = tempI32('rme'), n = freshId(ctx)
    return [
      ['local.set', `$${off}`, ['call', '$__str_to_buf', textOf(s)]],
      ['local.set', `$${len}`, ['call', '$__str_length', textOf(s)]],
      ['local.set', `$${pos}`, from],
      ['block', `$matched${n}`, ['loop', `$match${n}`,
        ['local.set', `$${at}`, ['local.set', `$${end}`, ['call', `$__regex_next_${m.id}`, get(off), get(len), get(pos)]]],
        ['br_if', `$matched${n}`, ['i32.lt_s', get(at), ['i32.const', 0]]],
        ...body(at, end),
        ...(once ? [] : [
          ['local.set', `$${pos}`, ['select', stepIR(m.unicode, get(off), get(len), get(end)), get(end), ['i32.eq', get(at), get(end)]]],
          ['br', `$match${n}`]])]],
    ]
  }

  // str.search(/re/) → first match position or -1
  ctx.core.emit['.string:search'] = (str, search) => {
    const id = resolveRegex(search)
    if (id == null) return byValue(str, search, [], (s, re) => held('__rx_search', re, s), ctx.core.emit['.search'])
    const s = temp('ss'), ms = tempI32('ssms'), me = tempI32('ssme')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, asF64(emit(str))],
      ['local.set', `$${ms}`, ['local.set', `$${me}`, ['call', `$__regex_search_${id}`, textOf(s), ['i32.const', 0]]]],
      ['f64.convert_i32_s', get(ms)]], 'f64')
  }

  // str.match(/re/): exec's answer, or with /g every match's text (22.2.6.8), null where there is none.
  ctx.core.emit['.string:match'] = (str, search) => {
    const id = resolveRegex(search)
    if (id == null) return byValue(str, search, [], (s, re) => held('__rx_match', re, s), ctx.core.emit['.match'])
    const m = patternOf(search, id), s = temp('sm')
    if (!m.global) {
      const { recv, hold } = m.sticky ? holdPattern(search) : { recv: null, hold: [] }, ms = tempI32('smms'), me = tempI32('smme')
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${s}`, asF64(emit(str))], ...hold,
        ['local.set', `$${ms}`, ['local.set', `$${me}`, ['call', `$__regex_search_${id}`, textOf(s), recv ? lastIndexRead(recv) : ['i32.const', 0]]]],
        ...cursorAt(recv, ms, me),
        ['if', ['result', 'f64'], ['i32.lt_s', get(ms), ['i32.const', 0]],
          ['then', ['f64.const', `nan:${NULL_NAN}`]],
          ['else', buildMatchArr(s, ms, me, m.groups, m.names)]]], 'f64')
    }
    const name = `__regex_texts_${id}`
    if (!ctx.core.stdlib[name]) {
      inc('__str_slice', '__alloc_hdr', '__list_put', '__mkptr')
      ctx.core.stdlib[name] = `(func $${name} (param $str i64) (result f64)
        (local $off i32) (local $len i32) (local $at i32) (local $end i32) (local $arr i32)
        (local.set $off (call $__str_to_buf (local.get $str)))
        (local.set $len (call $__str_length (local.get $str)))
        (call $__regex_next_${id} (local.get $off) (local.get $len) (i32.const 0)) (local.set $end) (local.set $at)
        (if (i32.lt_s (local.get $at) (i32.const 0)) (then (return (f64.const nan:${NULL_NAN}))))
        (local.set $arr (call $__alloc_hdr (i32.const 0) (i32.const 8)))
        (loop $match
          (local.set $arr (call $__list_put (local.get $arr) (call $__str_slice (local.get $str) (local.get $at) (local.get $end))))
          (call $__regex_next_${id} (local.get $off) (local.get $len) (select ${stepWat(m.unicode, '(local.get $end)')} (local.get $end) (i32.eq (local.get $at) (local.get $end)))) (local.set $end) (local.set $at)
          (br_if $match (i32.ge_s (local.get $at) (i32.const 0))))
        (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $arr)))`
      inc(name)
    }
    return rewound(search, typed(['call', `$${name}`, asI64(emit(str))], 'f64'))
  }
  // A sticky pattern's cursor after its one match, `$ms` to `$me`: the match's end, or the start.
  const cursorAt = (recv, ms, me) => !recv ? [] : [lastIndexSet(recv, ['f64.convert_i32_s', ['select', ['i32.const', 0], get(me), ['i32.lt_s', get(ms), ['i32.const', 0]]]])]
  /** `value`, a method's answer over every match of `search`, which leaves the instance's cursor at the start. */
  const rewound = (search, value) => {
    if (isLiteral(search)) return value
    const out = temp('rrw')
    return typed(['block', ['result', 'f64'], ['local.set', `$${out}`, value], lastIndexSet(asF64(emit(search)), ['f64.const', 0]), get(out)], 'f64')
  }

  // str.replace(/re/, repl) → replaced string. With the `g` flag every match is replaced; otherwise only the first.
  ctx.core.emit['.string:replace'] = (str, search, repl) => {
    const id = resolveRegex(search)
    if (id == null) return byValue(str, search, [repl], (s, re, repl) => held('__rx_replace', re, s, asI64(storedValue(repl ?? [, undefined]))), ctx.core.emit['.replace'])
    const m = patternOf(search, id)
    return replaceWith(str, search, repl, replaceByCall(m), replaceByText(m))
  }
  // str.replaceAll(/re/g, repl): the same, over a pattern that must be global (22.1.3.20 throws, and flags are static).
  ctx.core.emit['.string:replaceAll'] = (str, search, repl) => {
    if (resolveRegex(search) == null) return byValue(str, search, [repl], (s, re, repl) => held('__rx_replace', globalOf(re), s, asI64(storedValue(repl ?? [, undefined]))), ctx.core.emit['.replaceAll'])
    if (!flagsOf(search).includes('g')) err('replaceAll requires the /g flag (TypeError in JS)')
    return ctx.core.emit['.string:replace'](str, search, repl)
  }

  /** The string with each match's place taken by `piece(s, at, end)`, an i64 string: the walk in line, the instance's
   *  cursor read and moved as the flags ask. `held` are the statements that hold the replacement. */
  const replaceInline = (m, str, search, held, piece) => {
    inc('__sb_append', '__sb_append_part')
    const s = temp('rcs'), acc = temp('rca'), from = tempI32('rcf')
    const { recv, hold } = m.global || m.sticky ? holdPattern(search) : { recv: null, hold: [] }
    const part = to => ['local.set', `$${acc}`, ['call', '$__sb_append_part', textOf(acc), textOf(s), get(from), to]]
    const once = !m.global, start = tempI32('rcb')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, asF64(emit(str))], ...hold, ...held,
      ['local.set', `$${from}`, ['i32.const', 0]],
      ['local.set', `$${start}`, recv && once ? lastIndexRead(recv) : ['i32.const', 0]],
      ...(recv ? [lastIndexSet(recv, ['f64.const', 0])] : []),
      ['local.set', `$${acc}`, asF64(emit(['str', '']))],
      ...eachMatch(m, s, get(start), (at, end) => [
        ...(recv && once ? [lastIndexSet(recv, ['f64.convert_i32_s', get(end)])] : []),
        part(get(at)),
        ['local.set', `$${acc}`, ['call', '$__sb_append', textOf(acc), piece(s, at, end)]],
        ['local.set', `$${from}`, get(end)],
      ], once),
      part(['call', '$__str_length', textOf(s)]),
      typed(['local.get', `$${acc}`], 'f64')], 'f64')
  }
  // A function is called with the match, each group's text or undefined, where the match begins, the string and, where
  // the pattern names groups, the object of them (22.2.6.11 step 14.k).
  const replaceByCall = (m) => (str, search, repl) => {
    inc('__to_str', '__str_slice')
    const f = temp('rcfn')
    const group = (s, i) => typed(['if', ['result', 'f64'], ['i32.lt_s', ['global.get', `$__re_g${i}_start`], ['i32.const', 0]],
      ['then', ['f64.const', `nan:${UNDEF_NAN}`]],
      ['else', ['call', '$__str_slice', textOf(s), ['global.get', `$__re_g${i}_start`], ['global.get', `$__re_g${i}_end`]]]], 'f64')
    return replaceInline(m, str, search, [['local.set', `$${f}`, storedValue(repl)]], (s, at, end) =>
      ['call', '$__to_str', asI64(ctx.closure.hand(typed(get(f), 'f64'), [
        typed(['call', '$__str_slice', textOf(s), get(at), get(end)], 'f64'),
        ...Array.from({ length: m.groups }, (_, i) => group(s, i + 1)),
        typed(['f64.convert_i32_s', get(at)], 'f64'), typed(get(s), 'f64'),
        ...(m.names.some(Boolean) ? [typed(groupsObject(m.names, i => group(s, i)), 'f64')] : []),
      ]))])
  }
  // Any other value is put in as its text, its `$` patterns expanded (GetSubstitution, 22.1.3.19.1) from a table of the
  // groups' (start, end) that each match fills.
  const replaceByText = (m) => (str, search, repl) => {
    const subst = replacementHasPatterns(repl), named = m.names.some(Boolean)
    // A literal resolves `$<name>` to its group's number now; a string made at run time takes a table of the names.
    const text = subst && Array.isArray(repl) && repl[0] === 'str' && named
      ? ['str', repl[1].replace(/\$<([^>]*)>/g, (_, name) => { const k = m.names.indexOf(name); return k >= 1 ? '$' + k : '' })]
      : repl
    const namesIR = () => {
      if (!subst || text !== repl || !named) return ['i64.const', 0]
      inc('__alloc_hdr', '__mkptr')
      const t = tempI32('rnm')
      return ['i64.reinterpret_f64', ['block', ['result', 'f64'],
        ['local.set', `$${t}`, ['call', '$__alloc_hdr', ['i32.const', m.groups], ['i32.const', m.groups]]],
        ...Array.from({ length: m.groups }, (_, k) => ['f64.store', ['i32.add', get(t), ['i32.const', k * 8]],
          m.names[k + 1] ? asF64(emit(['str', m.names[k + 1]])) : ['f64.const', `nan:${UNDEF_NAN}`]]),
        mkPtrIR(PTR.ARRAY, 0, get(t))]]
    }
    if (subst) { inc('__str_subst', '__alloc'); ctx.module.include('string') }
    inc('__sb_append', '__sb_append_part', '__sb_seal')
    const name = `__regex_replace_${m.id}${subst ? '_subst' : ''}`, put = `__regex_piece_${m.id}`
    // One match's text, the patterns of `$repl` expanded, onto the build `$acc`
    if (subst && !ctx.core.stdlib[put]) ctx.core.stdlib[put] = `(func $${put} (param $acc f64) (param $str i64) (param $at i32) (param $end i32) (param $repl i64) (param $names i64) (result f64)
      (local $t i32)
      ${m.groups === 0 ? '' : `(local.set $t (call $__alloc (i32.const ${m.groups * 8})))`}
      ${Array.from({ length: m.groups }, (_, k) => `(i32.store offset=${k * 8} (local.get $t) (global.get $__re_g${k + 1}_start)) (i32.store offset=${k * 8 + 4} (local.get $t) (global.get $__re_g${k + 1}_end))`).join('\n      ')}
      (call $__str_subst (local.get $acc) (local.get $str) (local.get $at) (local.get $end) (local.get $repl) (local.get $t) (i32.const ${m.groups}) (local.get $names)))`
    if (subst) inc(put)
    if (m.sticky && !m.global) {
      const r = temp('rcr'), n = subst ? tempI64('rcn') : null
      return replaceInline(m, str, search, [['local.set', `$${r}`, ['f64.reinterpret_i64', toStrI64(text, argIR(text))]], ...(n ? [['local.set', `$${n}`, namesIR()]] : [])],
        (s, at, end) => subst ? ['i64.reinterpret_f64', ['call', '$__sb_seal', ['call', `$${put}`, asF64(emit(['str', ''])), textOf(s), get(at), get(end), textOf(r), get(n)]]] : textOf(r))
    }
    if (!ctx.core.stdlib[name]) {
      const next = pos => `(call $__regex_next_${m.id} (local.get $off) (local.get $len) ${pos}) (local.set $end) (local.set $at)`
      const rest = to => `(call $__sb_append_part (i64.reinterpret_f64 (local.get $acc)) (local.get $str) (local.get $from) ${to})`
      ctx.core.stdlib[name] = `(func $${name} (param $str i64) (param $repl i64)${subst ? ' (param $names i64)' : ''} (result f64)
        (local $off i32) (local $len i32) (local $at i32) (local $end i32) (local $from i32) (local $acc f64)
        (local.set $off (call $__str_to_buf (local.get $str)))
        (local.set $len (call $__str_length (local.get $str)))
        ${next('(i32.const 0)')}
        (if (i32.lt_s (local.get $at) (i32.const 0)) (then (return (f64.reinterpret_i64 (local.get $str)))))
        (local.set $acc ${EMPTY_STRING})
        (loop $match
          (local.set $acc ${rest('(local.get $at)')})
          (local.set $acc ${subst ? `(call $${put} (local.get $acc) (local.get $str) (local.get $at) (local.get $end) (local.get $repl) (local.get $names))`
            : '(call $__sb_append (i64.reinterpret_f64 (local.get $acc)) (local.get $repl))'})
          (local.set $from (local.get $end))
          ${m.global ? `${next(`(select ${stepWat(m.unicode, '(local.get $end)')} (local.get $end) (i32.eq (local.get $at) (local.get $end)))`)}
          (br_if $match (i32.ge_s (local.get $at) (i32.const 0)))` : ''})
        (call $__sb_seal ${rest('(local.get $len)')}))`
      inc(name)
    }
    const value = typed(['call', `$${name}`, asI64(emit(str)), toStrI64(text, argIR(text)), ...(subst ? [namesIR()] : [])], 'f64')
    return m.global ? rewound(search, value) : value
  }

  // str.matchAll(/re/g) → array of match arrays, each exec's (its groups under `.groups` where the pattern names them).
  // JS yields a lazy iterator, but an array satisfies both `[...m]` and `for (const x of m)`. The walk starts at the
  // instance's cursor and leaves it (22.2.6.9: a copy of the pattern is walked).
  const matchAll = (str, textIR, search) => {
    const id = resolveRegex(search)
    if (id == null) return byValue(str, search, [], (s, re) => held('__rx_match_all', globalOf(re), textIR(s)), noPattern)
    // 22.1.3.14: matchAll throws a TypeError without /g; flags are static here, so it is refused at compile time.
    if (!flagsOf(search).includes('g')) err('matchAll requires the /g flag (TypeError in JS)')
    inc('__alloc_hdr', '__list_put', '__mkptr')
    const m = patternOf(search, id), s = temp('mas'), arr = tempI32('mao'), { recv, hold } = holdPattern(search)
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, ['f64.reinterpret_i64', textIR(asI64(emit(str)))]], ...hold,
      ['local.set', `$${arr}`, ['call', '$__alloc_hdr', ['i32.const', 0], ['i32.const', 8]]],
      ...eachMatch(m, s, lastIndexRead(recv), (at, end) => [
        ['local.set', `$${arr}`, ['call', '$__list_put', get(arr), buildMatchArr(s, at, end, m.groups, m.names)]]]),
      mkPtrIR(PTR.ARRAY, 0, get(arr))], 'f64')
  }
  ctx.core.emit['.string:matchAll'] = (str, search) => matchAll(str, bits => bits, search)
  // Generic twin (unknown receiver): the method converts its receiver with ToString, so route through the coercion into
  // the same walk. Its presence also arms emit's runtime string-fork: with only the `.string:` key, a receiver of no
  // proven kind (`let src = tbl[k]` narrowed by a typeof-continue guard the static types can't follow) fell through to
  // the dyn-prop probe, yielded `undefined`, and for-of swallowed it silently: the self-compile global-snapshot sweep
  // scanned nothing (byte-parity root #2, pinned in test/regex.js).
  ctx.core.emit['.matchAll'] = (str, search) => matchAll(str, bits => toStrI64(null, typed(['f64.reinterpret_i64', bits], 'f64')), search)
  // A text is no pattern here: jz makes none of it at run time.
  const noPattern = () => {
    const thrower = throwHelperName(ctx, 'TypeError', 'matchAll takes a RegExp')
    inc(thrower)
    return typed(['block', ['result', 'f64'], ['call', `$${thrower}`], ['unreachable']], 'f64')
  }

  // One more element of an array that a walk of a pattern's matches fills, whose header holds how many it has: the
  // array, moved where it was full. Nothing else names it until the walk is over, so the old block needs no forwarding.
  ctx.core.stdlib.__list_put = `(func $__list_put (param $arr i32) (param $v f64) (result i32)
    (local $n i32) (local $cap i32) (local $more i32)
    (local.set $n (i32.load (i32.sub (local.get $arr) (i32.const 8))))
    (local.set $cap (i32.load (i32.sub (local.get $arr) (i32.const 4))))
    (if (i32.ge_u (local.get $n) (local.get $cap)) (then
      (local.set $cap (i32.shl (local.get $cap) (i32.const 1)))
      (call $__dense_check (local.get $cap))
      (local.set $more (call $__alloc_hdr (local.get $n) (local.get $cap)))
      (memory.copy (local.get $more) (local.get $arr) (i32.shl (local.get $n) (i32.const 3)))
      (local.set $arr (local.get $more))))
    (f64.store (i32.add (local.get $arr) (i32.shl (local.get $n) (i32.const 3))) (local.get $v))
    (i32.store (i32.sub (local.get $arr) (i32.const 8)) (i32.add (local.get $n) (i32.const 1)))
    (local.get $arr))`

  // str.split(/re/, limit) (22.2.6.14): the text between the matches, each match's captures between them, `limit` in all.
  ctx.core.emit['.string:split'] = (str, sep, limit) => {
    const id = resolveRegex(sep)
    if (id == null) return byValue(str, sep, [limit], (s, re, limit) => held('__rx_split', re, s, limitOf(limit)), ctx.core.emit['.split'])
    const splitName = `__regex_split_${id}`
    if (!ctx.core.stdlib[splitName]) {
      inc('__str_to_buf', '__str_slice', '__alloc_hdr', '__dense_check', '__list_put')
      const next = (index) => stepWat(fullUnicode(flagsOf(sep)), index)
      const put = (value) => `(local.set $arr (call $__list_put (local.get $arr) ${value}))
          (br_if $full (i32.ge_u (i32.load (i32.sub (local.get $arr) (i32.const 8))) (local.get $limit)))`
      const captures = []
      for (let i = 1; i <= ctx.runtime.regex.groups.get(id); i++) captures.push(put(`(if (result f64) (i32.lt_s (global.get $__re_g${i}_start) (i32.const 0))
            (then (f64.const nan:${UNDEF_NAN}))
            (else (call $__str_slice (local.get $str) (global.get $__re_g${i}_start) (global.get $__re_g${i}_end))))`))
      ctx.core.stdlib[splitName] = `(func $${splitName} (param $str i64) (param $limit i32) (result f64)
        (local $off i32) (local $len i32) (local $pos i32) (local $end i32) (local $from i32) (local $arr i32)
        (local.set $off (call $__str_to_buf (local.get $str)))
        (local.set $len (call $__str_length (local.get $str)))
        (local.set $arr (call $__alloc_hdr (i32.const 0) (i32.const 8)))
        (block $full
        (br_if $full (i32.eqz (local.get $limit)))
        ;; the empty text a match covers is no piece
        (if (i32.eqz (local.get $len))
          (then (br_if $full (i32.eqz (call $__regex_${id} (local.get $off) (local.get $len) (i32.const 0))))))
        (block $done (loop $next
          (br_if $done (i32.ge_s (local.get $pos) (local.get $len)))
          (local.set $end (call $__regex_${id} (local.get $off) (local.get $len) (local.get $pos)))
          ;; no match here, or one of nothing where the last ended
          (if (i32.or (i32.lt_s (local.get $end) (i32.const 0)) (i32.eq (local.get $end) (local.get $from)))
            (then (local.set $pos ${next('(local.get $pos)')}) (br $next)))
          ${put('(call $__str_slice (local.get $str) (local.get $from) (local.get $pos))')}
          ${captures.join('\n          ')}
          (local.set $from (local.get $end))
          (local.set $pos (select ${next('(local.get $end)')} (local.get $end) (i32.eq (local.get $pos) (local.get $end))))
          (br $next)))
        ${put('(call $__str_slice (local.get $str) (local.get $from) (local.get $len))')})
        (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $arr)))`
      inc(splitName)
    }
    return typed(['call', `$${splitName}`, asI64(emit(str)), limitOf(limit)], 'f64')
  }
  // ToUint32 of the limit; a string has no more pieces than INT32_MAX, and none given is no limit
  const limitOf = (limit) => {
    const all = ['i32.const', 0x7fffffff]
    if (limit === undefined) return all
    const l = temp('spl'), n = tempI32('spn'), lv = typed(get(l), 'f64')
    return ['block', ['result', 'i32'], ['local.set', `$${l}`, storedValue(limit)],
      ['local.set', `$${n}`, ['if', ['result', 'i32'], ['i64.eq', asI64(lv), ['i64.const', UNDEF_NAN]], ['then', all], ['else', toInt32(toNumF64(limit, lv))]]],
      ['select', all, get(n), ['i32.lt_s', get(n), ['i32.const', 0]]]]
  }
}
