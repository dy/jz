/**
 * ECMAScript's grammar (ECMA-262 13–16, Annex B): a source read in one pass to its tree, each early error asked where
 * its construct is read, the scopes of its names among them. Statements, functions, classes, patterns and operands are
 * read by recursive descent; what operators make of the operands, by subscript's core (subscript/parse), a loop over a
 * table of precedences. The tokens are tokens.js's.
 *
 * A node is `[op, …children]`, its position in the source on it (`loc`). A name is its text, a value `[, value]`:
 *   undefined `[]`, NaN `['nan']`, true `['bool', 1]`, 5n `['bigint', '5']`, /a/g `['//', 'a', 'g']`
 *     (no raw one of these stands in a tree: in the compiler compiled by itself each is the bits of a number)
 *   a.b `['.', a, 'b']`, a[b] `['[]', a, b]`, a(b) `['()', a, b]`, their optional forms `?.`, `?.[]`, `?.()`
 *   (a) `['()', a]`, [a] `['[]', a]`, {a, b: c} `['{}', [',', 'a', [':', 'b', c]]]`, a hole null, none null
 *   a++ `['++', a, null]`, ++a `['++', a]`, a ? b : c `['?', a, b, c]`, ...a `['...', a]`
 *   `a${b}` ['`', [, 'a'], b, [, '']], after a tag `['``', tag, …]`: text and values by turns
 *   a => b `['=>', 'a', b]`, () => {} `['=>', ['()', null], ['{}', null]]`, async a => b `['async', ['=>', …]]`
 *   function* f(a, b) {} `['function*', 'f', [',', 'a', 'b'], null]`, a method's name null, an expression's ''
 *   class A extends B {} `['class', 'A', 'B', members]`: `[':', key, function]`, `['get', key, params, body]`,
 *     a field 'x' or `['=', 'x', v]`, `['static', …]` around each, `['static', ['{}', body]]`; a key 'x', `[, 'x']`, `['[]', e]`
 * A list of statements is `[';', …]`, one alone itself, none null; a body stands without its braces, a block is
 * `['{}', body]`. A list of declarations: `['let', 'a', ['=', 'b', 1]]`; `for` heads: `[';', init, test, step]`,
 * `['of' | 'in', target, source]`; a label `[':', 'L', statement]`.
 *
 * @module grammar
 */
import { parse as core, token, lookup, prec, expr, loc, cur, idx, seek } from 'subscript/parse'
import { ahead, begin, begins, digit, escaped, fail, hole, line, octalAt, readName, readNumber, readRegExp, readString, readTemplate, space, wellFormed, wordAt } from './tokens.js'
import { hasOptionalChain, OWN, some, ungroup } from './ast.js'

// How tight an operator binds: what is read at a strength holds the operators above it.
const COMMA = 10, CONDITION = 19.7, ASSIGN = 20, OR = 30, AND = 40, RELATION = 90, ADD = 110, POWER = 130, PREFIX = 140,
  POSTFIX = 150, CALL = 160, MEMBER = 170

// The words that are not names everywhere (12.7.2): reserved ones, those strict code reserves, and those that mean
// something in some place.
const RESERVED = 1, STRICT = 2, PLACED = 3
const WORDS = new Map()
for (const [kind, words] of [
  [RESERVED, 'break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with'],
  [STRICT, 'implements interface let package private protected public static yield'],
  [PLACED, 'arguments async await eval Infinity NaN undefined using'],
]) for (const word of words.split(' ')) WORDS.set(word, kind)
/** A word some goal of a strict program reserves (a module's: `await` too). */
export const reservedWord = name => WORDS.get(name) < PLACED || name === 'await'

// What holds where the code being read stands.
const RETURN = 1, TARGET = 2, SUPER = 4, CONSTRUCT = 8, GENERATOR = 16, ASYNC = 32, PARAMS = 64, FIELD = 128, BLOCK = 256,
  LOOP = 512, BREAK = 1024, TOP = 2048
let inside = 0, strict = false, labels = null
// `in` is a `for` head's here, no operator
let noIn = false

// A source given no goal ('jz') is a script until what a module alone may hold makes it one (`ofModules`): an import, an
// export, an `await` at its top. What a module alone refuses waits for that: a module is strict code.
let goal = 'jz', module = false, doubt = '', doubtAt = -1
const inModule = (message, at) => {
  if (goal === 'module') fail(message, at)
  if (module) fail(`${message}: the source is a module`, at)
  if (goal === 'jz' && doubtAt < 0) { doubt = message; doubtAt = at }
}
const ofModules = () => {
  module = true
  if (doubtAt >= 0) inModule(doubt, doubtAt)
}
const strictly = (message, at) => { if (strict) fail(message, at); inModule(message, at) }

// ── What stands wrong ──

const found = (at) => {
  if (at >= cur.length) return 'the end of the source'
  const c = cur.charCodeAt(at)
  let to = at + 1
  if (begins(c) || digit(c)) while (to < cur.length && to - at < 40 && (begins(cur.charCodeAt(to)) || digit(cur.charCodeAt(to)))) to++
  return `'${cur.slice(at, to)}'`
}
const unexpected = (wanted, at = idx) => fail(`unexpected ${found(at)}: ${wanted} expected`, at)
// The name that stands here, where nothing else may.
const nameHere = (wanted = 'a name') => {
  const name = begins(space()) ? readName() : ''
  return name === '' ? unexpected(wanted) : name
}

// The operator whose right operand is read next, and where it stands: a missing operand is told of it.
let owner = '', ownerAt = -1
const missing = (op, at) => fail(`'${op}' without an operand`, at)

// ── Brackets ──

/** The brackets open where the reader stands, by position; below zero, `-1 - position`, one inside a `for` head's `in`. */
export const brackets = []
const open = (at = idx) => {
  brackets.push(noIn ? -1 - at : at)
  noIn = false
  seek(at + 1)
}
const shut = (close) => {
  if (space() !== close) {
    const at = brackets[brackets.length - 1], from = at < 0 ? -1 - at : at
    if (idx >= cur.length) fail(`unclosed '${cur[from]}'`, from)
    unexpected(`'${String.fromCharCode(close)}'`)
  }
  noIn = brackets.pop() < 0
  seek(idx + 1)
}

// The items up to the closing bracket, `one` reading each: `[',', …]`. `comma` is where the last one's comma stands,
// -1 for none.
let comma = -1
const listed = (close, one) => {
  const list = [',']
  let at = -1
  for (let c; (c = space()) !== close && c >= 0;) {
    at = -1
    list.push(one())
    if (space() !== 44) break
    at = idx
    if (list.length === 2) loc(list, at)
    seek(at + 1)
  }
  shut(close)
  comma = at
  return list
}
// A list as a node's child: one item is itself, none null.
const packed = list => list.length > 2 || list[1] === null ? list : list.length > 1 ? list[1] : null

// ── Expressions ──

// Where what is only a pattern's stands in the expression being read (13.2.5.1): the `=` of a shorthand `{ a = 1 }`, a
// second `__proto__: v`, a value's name an `=` gives something (`(undefined = 1) => …`); -1 for none. An `=`, an `=>` or a
// loop's `of` behind the literal claims it.
let cover = -1
const firm = () => {
  if (cover < 0) return
  const c = cur.charCodeAt(cover)
  fail(c === 61 ? 'an object literal has no initialized shorthand `{ a = 1 }`: a pattern has'
    : begins(c) && c !== 95 && c !== 92 ? 'invalid assignment target' : "duplicate '__proto__' data property", cover)
}
// The right operand of `op`, the operator just read.
const read = (p, op, at = idx - op.length) => {
  firm()
  owner = op
  ownerAt = at
  const node = expr(p)
  return node === undefined ? missing(op, at) : node
}
// An expression no pattern comes of, read on from `left` where that is given: at COMMA an AssignmentExpression, at 0 an Expression.
const value = (p, left) => {
  const was = left === undefined ? cover : -1
  if (left === undefined) cover = -1
  const node = expr(p, undefined, left)
  if (node === undefined) unexpected('an expression')
  firm()
  cover = was
  return node
}
// An item of what may turn out a pattern: `...a`, or an expression.
const item = () => space() === 46 && dots() ? spread(covered) : covered()
const covered = () => {
  const was = cover
  cover = -1
  const node = expr(COMMA)
  if (node === undefined) unexpected('an expression')
  if (was >= 0) cover = was
  return node
}
const dots = () => cur.charCodeAt(idx + 1) === 46 && cur.charCodeAt(idx + 2) === 46
// (a rest element is the last one, with no comma behind it, which a list does not keep)
const spread = (one) => {
  const at = idx
  seek(at + 3)
  const node = loc(['...', one()], at)
  if (space() === 44) node.comma = true
  return node
}

// The token behind an arrow function or a `yield`, or on the line below `a++`: no operator but the comma goes on from them.
let done = -1
const step = (a, p, c) => {
  if (idx === done && c !== 44) return null
  if (c === 105) return relation(a, p)
  if ((c === 43 || c === 45) && cur.charCodeAt(idx + 1) === c) return update(a, p, c)
  const operator = operators[c]
  return operator === undefined ? null : operator(a, p)
}

// The core is one for every parser of the process over it (subscript's own dialects): the reader tells it its operators in
// an empty table, takes them out and puts the table back; the core's hooks are the reader's while it reads (`program`).
const others = lookup.splice(0), strengths = { ...prec }
for (const op in prec) delete prec[op]
const infix = (op, p) => token(op, p, a => [op, a, read(p, op)])
for (const [p, ops] of [[AND, '&&'], [50, '|'], [60, '^'], [70, '&'], [80, '== != === !=='], [RELATION, '< > <= >='],
  [100, '<< >> >>>'], [ADD, '-'], [120, '* / %']]) for (const op of ops.split(' ')) infix(op, p)
const relation = (a, p) => {
  const at = idx, op = wordAt('in') ? 'in' : wordAt('instanceof') ? 'instanceof' : ''
  if (op === '' || p >= RELATION || noIn && op === 'in') return null
  seek(at + op.length)
  return loc([op, a, read(RELATION, op)], at)
}
// A text a `+` chain appends to a text is one with it: generated sources spell long data so, a chain thousands deep.
const isText = n => Array.isArray(n) && n.length === 2 && n[0] === undefined && typeof n[1] === 'string'
token('+', ADD, (a) => {
  const b = read(ADD, '+')
  if (isText(b) && a[0] === '+' && a.length === 3 && isText(a[2])) { a[2] = [, a[2][1] + b[1]]; return a }
  return ['+', a, b]
})
// (13.6: `-a ** b` says neither of its two readings)
const UNARY = new Set(['-', '+', '!', '~', 'typeof', 'void', 'delete', 'await'])
token('**', POWER, (a) => {
  if (Array.isArray(a) && a.length === 2 && UNARY.has(a[0])) fail(`the unary '${a[0]}' and '**' need parentheses to say which is first (ECMA-262 13.6)`, a.loc)
  return ['**', a, read(POWER - .5, '**')]
})
// (13.13: `??` beside `||` or `&&` needs parentheses)
const mixed = (n, op) => {
  if (Array.isArray(n) && (op === '??' ? n[0] === '||' || n[0] === '&&' : n[0] === '??'))
    fail(`'${op}' cannot be mixed with '${n[0]}' without parentheses: put one of the two in them`)
  return n
}
token('||', OR, a => ['||', mixed(a, '||'), read(OR, '||')])
token('??', OR, a => ['??', mixed(a, '??'), mixed(read(OR, '??'), '??')])

// (a chain of conditionals, each in the last one's place, and a comma's list are loops: neither has an end in sight)
token('?', CONDITION, (a) => {
  const first = ['?', a]
  for (let node = first; ;) {
    firm()
    const was = noIn
    noIn = false
    node.push(value(COMMA))
    noIn = was
    if (space() !== 58) unexpected("':'")
    seek(idx + 1)
    const last = read(CONDITION + .1, ':')
    if (space() !== 63 || idx === done) { node.push(last); return first }
    const next = loc(['?', last], idx)
    node.push(next)
    node = next
    seek(idx + 1)
  }
})
token(',', COMMA, (a) => {
  const list = [',', a]
  do list.push(read(COMMA, ',')); while (space() === 44 && seek(idx + 1))
  return list
})

token('=', ASSIGN, (a) => {
  const at = idx - 1
  if (nameOf(a) !== a) cover = a.loc
  else { cover = -1; settle(a, 0, at) }
  return ['=', a, value(COMMA)]
})
for (const op of '+= -= *= /= %= **= <<= >>= >>>= &= ^= |= &&= ||= ??='.split(' ')) token(op, ASSIGN, (a) => {
  target(a, idx - op.length)
  return [op, a, value(COMMA)]
})
token('=>', 200, () => fail('arrow parameters are a name or a list in parentheses, and an arrow function an operand only in parentheses', idx - 2))

// `a++` (13.4): on its operand's line.
const update = (a, p, c) => {
  if (line || p >= POSTFIX) return null
  const at = idx
  target(a, at)
  seek(at + 2)
  return loc([c === 43 ? '++' : '--', a, null], at)
}
// Whether a member, a call or a template, its token at `at`, goes on from `a`: from anything but `a++`, which a line's
// end ends, and with it what `a++` is an operand of.
const chain = (a, at) => {
  firm()
  if (!Array.isArray(a) || a.length !== 3 || a[0] !== '++' && a[0] !== '--') return true
  if (!line) fail(`an update '${a[0]}' is no object to read or call: put it in parentheses`)
  done = at
  return false
}
const nameAfter = (op) => {
  if (space() === 35) { if (op) fail('private field cannot be accessed through super'); return privateName(true) }
  return nameHere('a property name')
}
// (`a⏎.5`: a number begins the next line)
token('.', MEMBER, a => !(line && digit(cur.charCodeAt(idx))) && chain(a, idx - 1) && ['.', a, nameAfter(a === 'super')])
token('[', MEMBER, (a) => {
  if (!chain(a, idx - 1)) return
  open(idx - 1)
  const key = value(0)
  shut(93)
  return ['[]', a, key]
})
token('(', CALL, a => chain(a, idx - 1) && ['()', a, packed(args(idx - 1))])
token('`', MEMBER, (a) => {
  if (!chain(a, idx - 1)) return
  if (hasOptionalChain(a)) fail('optional chain cannot be used as a tagged template', idx - 1)
  return template(a)
})
token('?.', CALL, (a) => {
  const c = cur.charCodeAt(idx)
  if (digit(c) || !chain(a, idx - 2)) return      // a?.5:1
  switch (space()) {
    case 40: return ['?.()', a, packed(args(idx))]
    case 91: {
      open()
      const key = value(0)
      shut(93)
      return ['?.[]', a, key]
    }
    case 96: fail('optional chain cannot be used as a tagged template')
  }
  return ['?.', a, nameAfter(false)]
})
const operators = lookup.splice(0)
lookup.push(...others)
for (const op in prec) delete prec[op]
Object.assign(prec, strengths)

const args = (at) => {
  open(at)
  const list = listed(41, item)
  firm()
  return list
}

// ── Operands ──

const operand = (p, c) => {
  const op = owner, from = ownerAt, at = idx
  owner = ''
  if (begins(c)) {
    const word = readName()
    if (word !== '') return named(word, at, p, op, from)
  }
  if (digit(c) || c === 46 && digit(cur.charCodeAt(at + 1))) return readNumber(strict)
  switch (c) {
    case 34: case 39: return [, readString(strict)]
    case 40: return group(p)
    case 91: return array()
    case 123: return object()
    case 96: seek(at + 1); return template()
    case 47: return loc(readRegExp(), at)
    case 33: case 126: seek(at + 1); return unary(cur[at], at, p)
    case 43: case 45:
      if (cur.charCodeAt(at + 1) !== c) { seek(at + 1); return unary(cur[at], at, p) }
      if (p >= PREFIX) break
      seek(at + 2)
      const sign = cur.slice(at, at + 2), a = read(PREFIX - .5, sign)
      target(a, at)
      return loc([sign, a], at)
    case 35: {                                    // #a in b
      const name = privateName(true)
      if (p >= RELATION || noIn || space() !== 105 || !wordAt('in')) fail(`a private name is no value: '${name} in o' asks for it`, at)
      return name
    }
  }
}                                               // (undefined where none stands: its reader tells)
const unary = (op, at, p) => {
  if (p >= PREFIX) fail(`'${op}' and its operand stand in parentheses here`, at)
  const node = loc([op, read(PREFIX - .5, op, at)], at)
  if (op === 'delete') {
    const a = nameOf(ungroup(node[1]))
    if (typeof a === 'string') { if (a !== 'this') strictly(`'${a}' is a name, which strict code cannot delete`, at) }
    else if ((a[0] === '.' || a[0] === '?.') && typeof a[2] === 'string' && a[2].charCodeAt(0) === 35) fail(`private name '${a[2]}' cannot be deleted`, at)
  }
  return node
}

// Whether the token at the position begins an expression.
const starts = (c) => begins(c) ? !(wordAt('in') || wordAt('instanceof'))
  : digit(c) || c === 40 || c === 91 || c === 123 || c === 34 || c === 39 || c === 96 || c === 47 || c === 43 || c === 45 ||
    c === 33 || c === 126 || c === 35 || c === 46 && digit(cur.charCodeAt(idx + 1))
// Whether what follows a word on its line is an operand no name takes behind it: the word was meant for an operator.
const meant = () => {
  const c = space()
  return !line && (begins(c) ? !(wordAt('in') || wordAt('instanceof') || wordAt('of'))
    : digit(c) || c === 34 || c === 39 || c === 126 || c === 33 && cur.charCodeAt(idx + 1) !== 61)
}
const arrowed = () => space() === 61 && cur.charCodeAt(idx + 1) === 62

// What an operand that begins with `word`, just read, is.
const named = (word, at, p, op, from) => {
  if (WORDS.has(word)) {
    if (!escaped) switch (word) {
      case 'this': return word
      case 'null': return loc([, null], at)
      case 'true': return loc(['bool', 1], at)
      case 'false': return loc(['bool', 0], at)
      case 'typeof': case 'void': case 'delete': return unary(word, at, p)
      case 'function': return functionAt(at, false, false)
      case 'class': return classAt(at, false)
      case 'new': return construct(at)
      case 'super': return superAt(at, p)
      case 'import': return importAt(at, p)
      case 'async': return asyncAt(at, p)
      case 'await':
        if (awaits()) return awaitAt(at, p)
        if (meant()) { if (inside & TOP && goal === 'jz') ofModules(); fail('`await` outside an async function', at) }
        break
      case 'yield':
        if (inside & GENERATOR) return yieldAt(at, p)
        if (meant()) fail('yield outside a generator body', at)
        strictly('yield outside a generator body: strict code has no name of it', at)
    }
    if (op && !escaped && WORDS.get(word) === RESERVED) missing(op, from)
    identifier(word, at)
    if (VALUES.has(word) && !(p < ASSIGN && arrowed()))
      return hidden(word) ? word + OWN : loc(word === 'undefined' ? [] : word === 'NaN' ? ['nan'] : [, Infinity], at)
  }
  return p < ASSIGN && arrowed() ? arrow([',', word], -1, at, 0) : word
}
// `undefined`, `NaN` and `Infinity` are the values they name, and a parameter's, `undefined` in older code: a name
// apart from the value (OWN) where the parameter stands. A `var undefined` that is given nothing changes nothing, nor
// does `var undefined = void 0`.
const VALUES = new Set(['undefined', 'NaN', 'Infinity'])
let renamed = false
const hidden = (name) => {
  if (renamed) for (let s = scope; s; s = s.up) if (s.names) {
    if (s.names.has(name + OWN)) return true
    if (s.own && s.names.has(name)) return false
  }
  return false
}
const parameterOf = (name) => {
  if (!VALUES.has(name)) return name
  renamed = true
  return name + OWN
}
const unvalued = (name, at) => { if (VALUES.has(name)) fail(`'${name}' is a value's name: a binding of it is not supported, but as a parameter`, at) }
// Whether a value is written as none: `void 0`, in parentheses too.
const nothing = (n) => {
  while (Array.isArray(n) && n[0] === '()' && n.length === 2) n = n[1]
  return Array.isArray(n) && n[0] === 'void' && Array.isArray(n[1]) && n[1].length === 2 && n[1][0] === undefined
}
// The name such a value was read from: what a pattern binds, and `delete` is refused. (`1e999` is Infinity's node
// without a place in the source.)
const nameOf = a => !Array.isArray(a) ? a : a.length === 0 ? 'undefined' : a[0] === 'nan' ? 'NaN'
  : a[0] === undefined && a[1] === Infinity && a.loc !== undefined ? 'Infinity' : a

// A name that stands for a binding, or is one's, or a label's (13.1.1).
const identifier = (name, at) => {
  const kind = WORDS.get(name)
  if (kind === undefined) return
  if (kind === RESERVED) fail(`${escaped ? 'escaped ' : ''}reserved word '${name}' cannot be an identifier reference`, at)
  if (kind === STRICT) {
    if (name === 'yield' && inside & GENERATOR) fail("'yield' cannot be used as an identifier reference in this context", at)
    strictly(`'${name}' cannot be used as an identifier reference in strict mode`, at)
  } else if (name === 'await') {
    if (inside & (ASYNC | BLOCK)) fail("'await' cannot be used as an identifier reference in this context", at)
    inModule("'await' is no name in a module", at)
    awaitNamed = at
  } else if (name === 'arguments' && inside & FIELD) fail(`a class's ${inside & BLOCK ? 'static block' : 'field initializer'} cannot contain 'arguments'`, at)
}

const array = () => {
  const at = idx, list = [',']
  open()
  for (;;) {
    const c = space()
    if (c === 44) list.push(null)
    else if (c === 93 || !(c >= 0)) break
    else {
      list.push(item())
      if (space() !== 44) break
    }
    if (list.length === 2) loc(list, idx)
    seek(idx + 1)
  }
  shut(93)
  return loc(['[]', packed(list)], at)
}

// Whether the object literal being read has a `__proto__: v`
let proto = false
const object = () => {
  const at = idx, was = proto
  open()
  proto = false
  const list = listed(125, property)
  proto = was
  return loc(['{}', packed(list)], at)
}
const property = () => {
  if (space() === 46 && dots()) return spread(covered)
  const at = idx, key = heading(false), c = space()
  if (c === 40 || head) return method(key, at, SUPER)
  if (c === 58) {
    seek(idx + 1)
    if (key === '__proto__' || key[1] === '__proto__' && key[0] === undefined) {
      if (proto && cover < 0) cover = at
      proto = true
    }
    return loc([':', key, covered()], at)
  }
  if (typeof key !== 'string') unexpected("':'")
  identifier(key, at)
  const long = VALUES.has(key), a = long ? named(key, at, MEMBER) : key, from = idx
  if (c !== 61) return long ? loc([':', key, a], at) : key
  if (cover < 0) cover = from
  seek(from + 1)
  const node = loc(['=', a, value(COMMA)], from)
  return long ? loc([':', key, node], at) : node
}

// A template (13.2.8) behind its backtick, `tag`'s where one is given.
const template = (tag) => {
  const node = tag === undefined ? ['`'] : ['``', tag]
  for (;;) {
    const text = readTemplate(tag !== undefined)
    node.push(text === undefined ? [] : [, text])
    if (!hole) return tag === undefined && node.length === 2 ? node[1] : node
    open(idx - 1)
    node.push(value(0))
    shut(125)
  }
}

// `( … )`: an expression, or an arrow function's parameters.
const group = (p) => {
  const at = idx
  open()
  const list = listed(41, item), last = comma
  if (arrowed()) {
    if (p >= ASSIGN) fail('an arrow function stands in parentheses here', at)
    return arrow(list, at, at, 0)
  }
  if (list.length < 2) fail('empty parentheses hold no expression', at)
  if (last >= 0) fail('parentheses hold an expression: no comma ends it', last)
  for (let i = 1; i < list.length; i++) if (list[i][0] === '...') fail('parentheses hold an expression: `...` spreads in a list', list[i].loc)
  firm()
  return loc(['()', packed(list)], at)
}

const construct = (at) => {
  if (space() === 46 && !digit(cur.charCodeAt(idx + 1))) {
    seek(idx + 1)
    space()
    if (!wordAt('target')) unexpected('`target`')
    if (!(inside & TARGET)) fail('new.target outside a function', at)
    seek(idx + 6)
    return loc(['new.target'], at)
  }
  let made = read(CALL, 'new', at)
  const c = space()
  if (c === 40) { const from = idx; made = loc(['()', made, packed(args(from))], from) }
  else if (c === 63 && cur.charCodeAt(idx + 1) === 46 && !digit(cur.charCodeAt(idx + 2))) fail('an optional chain cannot be constructed')
  return loc(['new', made], at)
}
const superAt = (at, p) => {
  const c = space()
  if (c === 40 ? !(inside & CONSTRUCT) || p >= CALL : c !== 46 && c !== 91 || !(inside & SUPER))
    fail(c === 40 ? '`super()` is called in the constructor of a class with a base' : '`super.x` is read in a method', at)
  return 'super'
}
// `import(x)`, `import.meta`: in any source.
const importAt = (at, p) => {
  const c = space(), from = idx
  if (c === 46) {
    seek(from + 1)
    space()
    if (!wordAt('meta')) unexpected('`meta`')
    if (goal === 'script') fail('import.meta requires sourceType: module', at)
    ofModules()
    seek(idx + 4)
    return loc(['.', 'import', 'meta'], at)
  }
  if (c !== 40) fail('an import declaration stands at the module top level', at)
  if (p >= CALL) fail('`import()` cannot be constructed', at)
  const list = args(from)
  if (list.length < 2 || list.length > 3 || list[1][0] === '...') fail('`import()` takes a specifier', at)
  return loc(['()', 'import', packed(list)], from)
}

// Where a `yield` or an `await` expression, or `await` as a name, was read last: none stands in an arrow function's parameters.
let yielded = -1, awaited = -1, awaitNamed = -1
// Whether `await` is an operator here: in an async function, at the top of a module, and at the top of what may yet be
// one where an operand follows it.
const awaits = () => inside & ASYNC || inside & TOP && (goal === 'module' || module || goal === 'jz' && doubtAt < 0 && starts(space()))
const awaitAt = (at, p) => {
  if (inside & PARAMS) fail("'await' cannot stand in an async function's parameters", at)
  if (inside & TOP) ofModules()
  awaited = at
  return unary('await', at, p)
}
const yieldAt = (at, p) => {
  if (inside & PARAMS) fail("'yield' cannot stand in a generator's parameters", at)
  if (p >= ASSIGN) fail('a yield expression as an operand must stand in parentheses', at)
  yielded = at
  const c = space(), all = c === 42 && !line
  if (all) seek(idx + 1)
  const node = loc(all ? ['yield*', value(COMMA)] : ['yield', !line && starts(c) ? value(COMMA) : undefined], at)
  space()
  done = idx
  return node
}

// ── Functions ──

// An arrow function (15.3) at its `=>`, its parameters read as an expression's: `list` them, their parenthesis at
// `paren`, -1 for a name without one, the function from `from` on. `state` is ASYNC for an async one. A default was read
// before its `undefined` was known to be a parameter (`outrun`): a function's parameters are known as they are read.
const WHOLE = { skipArrow: false }
const outrun = (list, name) => scope.names.has(name + OWN) && some(list, n => nameOf(n) === name, WHOLE)
const arrow = (list, paren, from, state) => {
  const at = idx
  if (line) fail('line terminator between arrow function parameters and =>')
  if (yielded >= from || awaited >= from || state && awaitNamed >= from) fail('arrow parameters hold no `yield` and no `await`', from)
  seek(at + 2)
  cover = -1
  const was = entered(inside & (TARGET | SUPER | CONSTRUCT | FIELD) | RETURN | state)
  settleAll(list, PARAMETER, from)
  if (twice >= 0) fail('duplicate arrow parameter', twice)
  if (renamed && scope.names) for (const name of VALUES) if (outrun(list, name))
    fail(`'${name}' is a parameter of an arrow function, whose defaults read the value by the name: name it otherwise, or write a \`function\``, from)
  const head = paren < 0 ? list[1] : loc(['()', packed(list)], paren)
  const c = space(), begun = idx
  const node = loc(['=>', head, c === 123 ? loc(['{}', bodyOf(list)], begun) : value(COMMA)], at)
  left(was)
  space()
  done = idx
  return state ? loc(['async', node], from) : node
}
// Behind the word `async`: an async function, an async arrow function, or the name.
const asyncAt = (at, p) => {
  const c = space()
  if (line) return 'async'
  if (begins(c)) {
    if (wordAt('function')) { seek(idx + 8); return functionAt(at, true, false) }
    if (p >= ASSIGN || wordAt('in') || wordAt('instanceof') || wordAt('of') && cur.substr(ahead(idx + 2), 2) !== '=>') return 'async'
    const from = idx, name = readName()
    identifier(name, from)
    return arrowed() ? arrow([',', name], -1, at, ASYNC) : unexpected("'=>'")
  }
  if (c !== 40 || p >= ASSIGN) return p < ASSIGN && arrowed() ? arrow([',', 'async'], -1, at, 0) : 'async'
  const from = idx
  open()
  const list = listed(41, item)
  if (arrowed()) return arrow(list, from, at, ASYNC)
  firm()
  return loc(['()', 'async', packed(list)], from)
}

// The state of a function's code, a field's or a static block's: what it was is put back behind it.
const entered = (state) => {
  const was = { inside, tight: strict, labels, yielded, awaited, awaitNamed, twice, weak }
  inside = state
  labels = null
  yielded = awaited = awaitNamed = twice = weak = -1
  scope = { up: scope, names: null, own: true, clauses: false }
  return was
}
const left = (was) => {
  inside = was.inside
  strict = was.tight
  labels = was.labels
  yielded = was.yielded
  awaited = was.awaited
  awaitNamed = was.awaitNamed
  twice = was.twice
  weak = was.weak
  scope = scope.up
}

// A function's parameters and body (15.1, 15.2) behind `node`'s own children. `name` its own, at `nameAt`; `only` how
// many parameters an accessor has, -1 for a method's, distinct in any code.
const routine = (node, state, name, nameAt, only) => {
  const was = entered(state | PARAMS)
  if (name) weaken(name, nameAt)
  if (space() !== 40) unexpected("'('")
  const at = idx
  open()
  const list = listed(41, parameter)
  for (let i = 1; i < list.length; i++) if (list[i][0] === '...' && (list[i].comma || i < list.length - 1)) fail('rest parameter must be last, with no trailing comma', list[i].loc)
  if (only !== undefined && twice >= 0) fail('duplicate method parameter', twice)
  if (only >= 0 && (list.length - 1 !== only || comma >= 0 || only && list[1][0] === '...')) fail(only ? 'setter must have exactly one parameter' : 'getter must have no parameters', at)
  if (twice >= 0) { if (simple(list)) strictly('duplicate parameter', twice); else fail('duplicate parameter', twice) }
  inside = state
  if (space() !== 123) unexpected("'{'")
  node.push(packed(list), bodyOf(list))
  left(was)
  return node
}
const parameter = () => {
  if (space() === 46 && dots()) return spread(parameterName)
  const a = parameterName()
  if (space() !== 61) return a
  const at = idx
  seek(at + 1)
  return loc(['=', a, value(COMMA)], at)
}
const parameterName = () => binding(PARAMETER)
const simple = list => list.every(a => typeof a === 'string')
// A function's body: a `'use strict'` in its head holds for its parameters' names too.
const bodyOf = (list) => {
  open()
  const body = statements(true, simple(list))
  shut(125)
  return body
}

const functionAt = (at, later, declared, unnamed) => {
  const star = space() === 42
  if (star) seek(idx + 1)
  const c = space(), nameAt = idx, was = inside, state = RETURN | TARGET | (star ? GENERATOR : 0) | (later ? ASYNC : 0)
  let name = ''
  if (c !== 40) {
    name = nameHere("a name or '('")
    if (!declared) inside = state                 // an expression's own name stands in it, a declaration's around it
    identifier(name, nameAt)
    unvalued(name, nameAt)
    inside = was
    if (declared) bind(name, scope.own && (goal !== 'module' || scope.up) ? VAR | HOISTED : strict || star || later ? LEXICAL : HOISTED, nameAt)
    else if (name === 'eval' || name === 'arguments') strictly(`'${name}' cannot be bound in strict mode`, nameAt)
  } else if (declared && !unnamed) unexpected('a name')
  const node = routine(loc([star ? 'function*' : 'function', name], at), state, name, nameAt)
  return later ? loc(['async', node], at) : node
}

// ── Members of classes and of object literals ──

// The head of a member: what stands before its name (`head`), and the name. `static`, `async`, `get` and `set` are
// names themselves where none follows them. '' is a static block's.
const FIXED = 1, LATER = 2, STAR = 4, GET = 8, SET = 16
let head = 0
const heading = (ofClass) => {
  head = 0
  for (;;) {
    if (space() === 42 && !(head & (STAR | GET | SET))) { head |= STAR; seek(idx + 1); continue }
    const key = memberName(ofClass)
    if (escaped || typeof key !== 'string' || head & (STAR | GET | SET)) return key
    const c = space(), more = begins(c) || digit(c) || c === 34 || c === 39 || c === 91 || c === 35 || c === 46
    if (key === 'static' && ofClass && !head && (more || c === 42 || c === 123)) {
      head = FIXED
      if (c === 123) return ''
    } else if (key === 'async' && !(head & LATER) && !line && (more || c === 42)) head |= LATER
    else if ((key === 'get' || key === 'set') && !(head & LATER) && more) head |= key === 'get' ? GET : SET
    else return key
  }
}
const memberName = (ofClass) => {
  const c = space(), at = idx
  if (begins(c)) {
    const name = readName()
    if (name !== '') return name
  }
  if (c === 34 || c === 39) return [, readString(strict)]
  if (digit(c) || c === 46 && digit(cur.charCodeAt(at + 1))) {
    const n = readNumber(strict)
    return n[0] === 'bigint' ? [, n[2] ?? n[1]] : n   // (a BigInt names by its digits)
  }
  if (c === 35 && ofClass) return privateName(false)
  if (c !== 91) unexpected('a member')
  const was = head                                // (the name may hold members of its own)
  open()
  const key = value(COMMA)
  shut(93)
  head = was
  return loc(['[]', key], at)
}
// A method or an accessor at its parameters. An accessor named by a number is known by its text, as by any name.
const method = (key, at, state) => {
  const is = head
  if (is & (GET | SET) && Array.isArray(key) && typeof key[1] === 'number') key = String(key[1])
  const node = loc(is & GET ? ['get', key] : is & SET ? ['set', key] : [is & STAR ? 'function*' : 'function', null], at)
  routine(node, state | RETURN | TARGET | (is & STAR ? GENERATOR : 0) | (is & LATER ? ASYNC : 0), '', at, is & GET ? 0 : is & SET ? 1 : -1)
  return is & (GET | SET) ? node : loc([':', key, is & LATER ? loc(['async', node], at) : node], at)
}

// ── Classes ──

// The private names (15.7.1) of the class being read: those declared, those used before they are.
let privates = null
const privateName = (used) => {
  const at = idx
  seek(at + 1)
  const text = begins(cur.charCodeAt(at + 1)) ? readName() : ''
  if (text === '') unexpected('a private name')
  const name = '#' + text
  if (used) {
    if (!privates) fail(`private name '${name}' is not declared in this class`, at)
    if (!privates.names.has(name)) privates.used.push(name, at)
  }
  return name
}
const declarePrivate = (name, at) => {
  if (name === '#constructor') fail("private name '#constructor' is forbidden", at)
  // a getter and a setter of one name, both static or neither, are one member
  const had = privates.names.get(name), half = head & (GET | SET) ? head & (FIXED | GET | SET) : 0
  if (had !== undefined && (!half || had !== (half ^ (GET | SET)))) fail(`duplicate private name '${name}'`, at)
  privates.names.set(name, had === undefined ? half : 0)
}

// A class (15.7), strict code all of it.
const classAt = (at, declared, unnamed) => {
  const tight = strict
  strict = true
  const c = space(), nameAt = idx
  let name = null, base = null
  if (begins(c) && !wordAt('extends')) {
    name = nameHere()
    identifier(name, nameAt)
    unvalued(name, nameAt)
    if (declared) bind(name, LEXICAL, nameAt)
    else if (name === 'eval' || name === 'arguments') fail(`'${name}' cannot be bound in strict mode`, nameAt)
  } else if (declared && !unnamed) unexpected('a name')
  if (space() === 101 && wordAt('extends')) { seek(idx + 7); base = value(POSTFIX) }
  if (space() !== 123) unexpected("'{'")
  const was = privates, list = [';']
  privates = { names: new Map(), used: [], made: false }
  open()
  for (let from, c; (c = space()) !== 125 && c >= 0;) {
    if (c === 59) { seek(idx + 1); continue }
    if (list.length === 1) from = idx
    list.push(member(base !== null))
    if (list.length === 3) loc(list, from)
  }
  shut(125)
  const { names, used } = privates
  privates = was
  for (let i = 0; i < used.length; i += 2) if (!names.has(used[i])) {
    if (!was) fail(`private name '${used[i]}' is not declared in this class`, used[i + 1])
    if (!was.names.has(used[i])) was.used.push(used[i], used[i + 1])
  }
  strict = tight
  return loc(['class', name, base, list.length > 2 ? list : list.length > 1 ? list[1] : null], at)
}
const member = (derived) => {
  const at = idx, key = heading(true), isStatic = head & FIXED
  if (key === '') {
    const was = entered(TARGET | SUPER | FIELD | BLOCK), from = idx
    open()
    const body = statements(false, true)
    shut(125)
    left(was)
    return loc(['static', loc(['{}', body], from)], at)
  }
  const name = typeof key === 'string' ? key : key[0] === undefined ? key[1] : null
  if (typeof key === 'string' && key.charCodeAt(0) === 35) declarePrivate(key, at)
  if (isStatic && name === 'prototype') fail("static class element cannot be named 'prototype'", at)
  if (space() === 40 || head & ~FIXED) {
    const makes = !isStatic && name === 'constructor'
    if (makes && head) fail('class constructor cannot be an accessor, async function, or generator', at)
    if (makes && privates.made) fail('class cannot declare more than one constructor', at)
    if (makes) privates.made = true
    const node = method(key, at, makes && derived ? SUPER | CONSTRUCT : SUPER)
    return isStatic ? loc(['static', node], at) : node
  }
  if (name === 'constructor') fail("class field cannot be named 'constructor'", at)
  let node = isStatic ? loc(['static', key], at) : key
  if (cur.charCodeAt(idx) === 61) {
    const from = idx, was = entered(TARGET | SUPER | FIELD)
    seek(from + 1)
    node = loc(['=', node, value(COMMA)], from)
    left(was)
  }
  const c = space()
  if (c !== 59 && c !== 125 && !line) fail('class fields on the same line require a semicolon or LineTerminator')
  return node
}

// ── Names ──

// What declares a name, by its scope (14.2.1, 14.3.1, 16.1.1; B.3.2): a `var`, a lexical declaration, a function a block
// holds (at the top of a function both it and a `var`), a plain name of a `catch`, a parameter.
const VAR = 1, LEXICAL = 2, HOISTED = 4, CAUGHT = 8, PARAMETER = 16, EXPORTED = 32
let scope = null
// The first parameter whose name an earlier one has, and the first of a name only sloppy code may bind
let twice = -1, weak = -1
const weaken = (name, at) => { if (weak < 0 && !strict && (WORDS.get(name) === STRICT || name === 'eval' || name === 'arguments')) weak = at }
const inBlock = () => { scope = { up: scope, names: null, own: false, clauses: false } }

const bind = (name, kind, at) => {
  if (kind & LEXICAL && name === 'let') fail("'let' cannot be a lexical binding", at)
  if (name === 'eval' || name === 'arguments') strictly(`'${name}' cannot be bound in strict mode`, at)
  if (kind !== VAR || name !== 'undefined') unvalued(name, at)
  if (kind & EXPORTED) exported(name, at)
  // (a `var` is its function's, declared through every block on the way there)
  for (let s = scope; ; s = s.up) {
    if (!s.names) s.names = new Map()
    const had = s.names.get(name) ?? 0
    if (kind & VAR ? had & LEXICAL || had & HOISTED && !s.own : kind & HOISTED ? had & ~HOISTED : kind & LEXICAL && had)
      fail(`duplicate declaration '${name}'`, at)
    // (functions of one name: a block of strict code holds one, the top of a module nothing else of it either)
    if (had && (s.own ? kind & VAR && !s.up && (had | kind) & HOISTED : kind & HOISTED)) inModule(`duplicate declaration '${name}'`, at)
    if (kind & PARAMETER) {
      weaken(name, at)
      if (had && twice < 0) twice = at
    }
    s.names.set(name, had | (kind & VAR && !s.own ? VAR : kind & ~EXPORTED))
    if (s.own || !(kind & VAR)) return
  }
}

// A name or a pattern to bind, and its names declared as `kind`.
const binding = (kind) => {
  const c = space(), at = idx
  if (c === 91 || c === 123) {
    const node = c === 91 ? array() : object()
    cover = -1
    settle(node, kind, at)
    return node
  }
  let name = nameHere()
  identifier(name, at)
  if (kind === PARAMETER) name = parameterOf(name)
  bind(name, kind, at)
  return name
}
// What was read as an expression is a pattern (13.15.5, 14.3.3): an assignment's targets where `kind` is 0, else names
// to declare.
const settle = (node, kind, at) => {
  const keyed = node[0] === '{}'
  if (typeof node !== 'string' && (keyed || node[0] === '[]' && node.length === 2)) {
    if (node[1] !== null && node[1][0] === ',') settleAll(node[1], kind, node.loc, keyed)
    else if (node[1] !== null) settleIn(node, 1, true, kind, node.loc, keyed)
  } else if (!kind) target(node, at)
  else if (typeof node === 'string' && node !== 'this') { unvalued(node, at); bind(node, kind, at) }
  else fail('invalid destructuring target: a declaration binds names', node.loc ?? at)
}
const settleAll = (list, kind, at, keyed) => {
  for (let i = 1; i < list.length; i++) if (list[i] !== null) settleIn(list, i, i === list.length - 1, kind, at, keyed)
}
// The item in `node[k]` of a pattern's list, the `last` of them or not; `keyed` in an object's.
const settleIn = (node, k, last, kind, at, keyed) => {
  const a = node[k]
  if (typeof a !== 'string' && a.loc !== undefined) at = a.loc
  if (a[0] === '...') {
    if (!last || a.comma) fail('rest element must be last, with no trailing comma', at)
    if (keyed && (a[1][0] === '{}' || a[1][0] === '[]' && a[1].length === 2 || kind && typeof nameOf(a[1]) !== 'string')) fail('the rest of an object pattern is a name', at)
    node = a
    k = 1
  } else {
    if (keyed && typeof a !== 'string' && a[0] === ':') { node = a; k = 2 }
    else if (keyed && typeof a !== 'string' && a[0] !== '=') fail('invalid destructuring target', at)
    if (node[k][0] === '=') { node = node[k]; k = 1 }
  }
  if (kind) node[k] = kind === PARAMETER ? parameterOf(nameOf(node[k])) : nameOf(node[k])
  settle(node[k], kind, at)
}
// A name or a member (13.15.1), in parentheses or not.
const target = (node, at) => {
  const a = ungroup(node)
  if (typeof a === 'string' ? a === 'this' : a[0] !== '.' && (a[0] !== '[]' || a.length < 3) || a[1] === 'import' || hasOptionalChain(a))
    fail('invalid assignment target', at)
  if (a === 'eval' || a === 'arguments') strictly(`cannot assign to '${a}' in strict mode`, at)
}

// ── Statements ──

// Where a statement stands: in a list, at the top of the source, as the body of another (no declaration), behind a label.
const LIST = 0, SOLE = 1, LABEL = 2

// The statements up to a `}`, the end, or a `switch`'s next clause. `head` says a body's directives may stand first
// (11.2.1); its parameters are `plain` names.
const statements = (head, plain, clauses) => {
  const from = idx
  let list = null, only = null, first = 0
  for (;;) {
    const c = space(), at = idx
    if (c === 125 || !(c >= 0) || clauses && (wordAt('case') || wordAt('default'))) return list ?? only
    const node = statement(LIST)
    if (head) {
      head = (c === 34 || c === 39) && isText(node)
      if (head && cur.substr(at + 1, 10) === 'use strict' && cur.charCodeAt(at + 11) === c) tighten(plain, from, at)
    }
    if (node === null) continue
    if (only === null) { only = node; first = at }
    else if (list === null) list = loc([';', only, node], first)
    else list.push(node)
  }
}
const tighten = (plain, from, at) => {
  if (!plain) fail("'use strict' is forbidden with non-simple parameters", at)
  if (octalAt >= from) fail('legacy escape is forbidden in strict mode', octalAt)
  strict = true
  if (weak >= 0) fail(`${found(weak)} cannot be bound in strict mode`, weak)
  if (twice >= 0) fail(`duplicate parameter ${found(twice)}`, twice)
}

// One statement; null for an empty one.
const statement = (slot) => {
  const c = space(), at = idx
  if (c === 59) { seek(at + 1); return null }
  if (c === 123) return loc(['{}', block()], at)
  let node
  if (begins(c)) {
    const word = readName()
    if (word !== '') {
      if (!escaped && WORDS.has(word) && (node = keyword(word, at, slot)) !== undefined) return node
      if (space() === 58) return labelled(word, at, slot)
      node = named(word, at, 0, '', 0)
    }
  }
  node = value(0, node)
  ends()
  return node
}
// A statement ends by `;`, before a `}`, at the end of the source or of its line (12.10).
const ends = () => {
  const c = space()
  if (c === 59) seek(idx + 1)
  else if (!line && c !== 125 && c >= 0) fail('Expected ; or a line break before this statement')
}
// `{ … }` in a scope of its own: what stands in it.
const block = () => {
  if (space() !== 123) unexpected("'{'")
  inBlock()
  open()
  const body = statements(false, true)
  shut(125)
  scope = scope.up
  return body
}
// The body of an `if`, a loop, a `with`: a block's stands without its braces.
const arm = () => space() === 123 ? block() : statement(SOLE)
const round = () => {
  const was = inside
  inside |= LOOP | BREAK
  const body = arm()
  inside = was
  return body
}
const condition = () => {
  if (space() !== 40) unexpected("'('")
  open()
  const test = value(0)
  shut(41)
  return test
}
const listOnly = (what, slot, at) => {
  if (slot !== LIST) fail(slot === LABEL ? `a label stands before a statement, not a ${what} declaration` : `${what} declaration requires a block in statement position`, at)
}

// The statement that `word`, just read, begins; undefined where it begins an expression.
const keyword = (word, at, slot) => {
  switch (word) {
    case 'var': return declaration('var', VAR, at)
    case 'const': listOnly(word, slot, at); return declaration('const', LEXICAL, at)
    case 'let':
      if (!lets(idx, slot)) return
      listOnly(word, slot, at)
      return declaration('let', LEXICAL, at)
    case 'using':
      if (!uses(idx, false)) return
      return resource(at, slot, false)
    case 'await':
      if (!awaitsUsing()) return
      space()
      seek(idx + 5)
      return resource(at, slot, true)
    case 'function':
      if (slot === SOLE || slot === LABEL && space() === 42) fail('function declaration requires a block in statement position', at)
      if (slot === LABEL) strictly('function declaration requires a block in statement position: a label holds one in sloppy code alone', at)
      return functionAt(at, false, true)
    case 'async': {
      space()
      if (line || !wordAt('function')) return
      listOnly('async function', slot, at)
      seek(idx + 8)
      return functionAt(at, true, true)
    }
    case 'class': listOnly(word, slot, at); return classAt(at, true)
    case 'if': return ifAt(at)
    case 'else': fail("an 'else' stands right behind its 'if': a `;` after a block, or another statement, ends the `if`", at)
    case 'for': return forAt(at)
    case 'while': looped(at); return loc(['while', condition(), round()], at)
    case 'do': {
      looped(at)
      const node = loc(['do', round()], at)
      space()
      if (!wordAt('while')) unexpected('`while`')
      seek(idx + 5)
      node.push(condition())
      if (space() === 59) seek(idx + 1)      // (it may end on its line without one, 12.10.1)
      return node
    }
    case 'switch': return switchAt(at)
    case 'try': return tryAt(at)
    case 'with':
      strictly("'with' is forbidden in strict mode", at)
      return loc(['with', condition(), arm()], at)
    case 'return': {
      if (!(inside & RETURN)) fail('return outside a function', at)
      const c = space(), node = loc(['return'], at)
      if (!line && c !== 59 && c !== 125 && c >= 0) node.push(value(0))
      ends()
      return node
    }
    case 'throw': {
      space()
      if (line) fail('`throw` and what it throws stand on one line', at)
      const node = loc(['throw', value(0)], at)
      ends()
      return node
    }
    case 'break': case 'continue': return jump(word, at)
    case 'debugger': ends(); return loc(['debugger'], at)
    case 'import': {
      const c = space()
      return c === 40 || c === 46 ? undefined : importDeclaration(at, slot)
    }
    case 'export': return exportDeclaration(at, slot)
  }
}

const ifAt = (at) => {
  const first = loc(['if', condition(), arm()], at)
  for (let node = first; ;) {                     // `else if`s one after another, in a loop
    space()
    if (!wordAt('else')) return first
    seek(idx + 4)
    space()
    const from = idx
    if (!wordAt('if')) {
      const other = arm()
      if (other !== null) node.push(other)
      return first
    }
    seek(from + 2)
    const next = loc(['if', condition(), arm()], from)
    node.push(next)
    node = next
  }
}
const switchAt = (at) => {
  const node = loc(['switch', condition()], at), was = inside
  if (space() !== 123) unexpected("'{'")
  inside |= BREAK
  inBlock()
  scope.clauses = true
  open()
  for (let other = false, c; (c = space()) !== 125 && c >= 0;) {
    const from = idx, isCase = wordAt('case')
    if (!isCase && !wordAt('default')) unexpected('`case` or `default`')
    if (!isCase && other) fail('switch cannot contain multiple default clauses')
    seek(from + (isCase ? 4 : 7))
    const clause = loc(isCase ? ['case', value(0)] : ['default'], from)
    if (!isCase) other = true
    if (space() !== 58) unexpected("':'")
    seek(idx + 1)
    clause.push(statements(false, true, true))
    node.push(clause)
  }
  shut(125)
  scope = scope.up
  inside = was
  return node
}
const tryAt = (at) => {
  const node = loc(['try', block()], at)
  space()
  if (wordAt('catch')) {
    const from = idx
    seek(from + 5)
    inBlock()                                     // the parameter's scope and the body's are one (14.15.1)
    let param = null
    if (space() === 40) {
      open()
      const c = space()
      param = binding(c === 91 || c === 123 ? LEXICAL : CAUGHT)
      shut(41)
    }
    if (space() !== 123) unexpected("'{'")
    open()
    const body = statements(false, true)
    shut(125)
    scope = scope.up
    node.push(loc(['catch', param, body], from))
    space()
  }
  if (wordAt('finally')) { const from = idx; seek(from + 7); node.push(loc(['finally', block()], from)) }
  return node.length > 2 ? node : unexpected('`catch` or `finally`')
}

// Labels (14.13), the nearest first: `at` is where the statement each stands on begins.
const labelled = (name, at, slot) => {
  identifier(name, at)
  for (let l = labels; l; l = l.up) if (l.name === name) fail(`duplicate label '${name}'`, at)
  seek(idx + 1)
  space()
  labels = { up: labels, name, at: idx, loop: false }
  for (let l = labels.up; l && l.at === at; l = l.up) l.at = idx
  const body = statement(slot === SOLE ? SOLE : LABEL)
  labels = labels.up
  // (a function a label stands before, sloppy code's (B.3.1), is one of the list's, and no jump names its label)
  return Array.isArray(body) && body[0] === 'function' ? body : loc([':', name, body], at)
}
const looped = (at) => { for (let l = labels; l && l.at === at; l = l.up) l.loop = true }
const jump = (op, at) => {
  const c = space(), from = idx, node = loc([op], at)
  if (!line && begins(c)) {
    const name = readName()
    let l = labels
    while (l && l.name !== name) l = l.up
    if (!l) fail(`${op} to a label '${name}' that no statement around it has`, from)
    if (op === 'continue' && !l.loop) fail(`continue to the label '${name}', which stands before no loop`, from)
    node.push(name)
  } else if (!(inside & (op === 'break' ? BREAK : LOOP))) fail(`${op} outside loop${op === 'break' ? ' or switch' : ''}`, at)
  ends()
  return node
}

// ── Declarations ──

// Whether a `let` whose word ends at `i` begins a declaration (14.3.1): a bracket, a brace or a name follows it. In a
// body's or a label's place none may stand (14.5): `let [` is one, and so is what follows on its line, to be refused;
// before a line's end the word is a name of sloppy code.
const lets = (i, slot) => {
  const at = ahead(i), c = cur.charCodeAt(at)
  if (c === 91) return true
  return (slot === LIST || ahead(i, true) >= 0) && (c === 123 || begins(c) && !wordAt('in', at) && !wordAt('instanceof', at))
}
// Whether a `using` whose word ends at `i` does: a name follows it on its line. In a `for` head `using of` is the name,
// but before an `=`.
const uses = (i, inHead) => {
  const at = ahead(i, true)
  return at >= 0 && begins(cur.charCodeAt(at)) && !wordAt('in', at) && !wordAt('instanceof', at) &&
    !(inHead && wordAt('of', at) && cur.charCodeAt(ahead(at + 2)) !== 61)
}
const awaitsUsing = () => {
  const at = ahead(idx, true)
  return at >= 0 && wordAt('using', at) && uses(at + 5, false)
}

// The declarators behind a declaration's word. `bare` is where one stands that a loop alone may leave without an
// initializer: `const a`, `let [a]`, `using a`.
let bare = -1
const declarators = (node, kind) => {
  bare = -1
  do {
    space()
    const at = idx, a = binding(kind)
    if (node[0] === 'using' && typeof a !== 'string') fail('using declaration requires an initialized identifier binding', at)
    if (space() !== 61) {
      if (bare < 0 && (node[0] === 'const' || node[0] === 'using' || typeof a !== 'string')) bare = at
      node.push(a)
    } else {
      const from = idx, first = bare
      seek(from + 1)
      const given = value(COMMA)
      if (a === 'undefined' && nothing(given) && !hidden(a)) node.push(a)
      else {
        unvalued(a, at)
        node.push(loc(['=', a, given], from))
      }
      bare = first
    }
  } while (space() === 44 && seek(idx + 1))
  return node
}
const initialized = (node) => {
  if (bare >= 0) fail(node[0] === 'using' ? 'using declaration requires an initialized identifier binding' : `${node[0] === 'const' ? 'const' : 'destructuring'} declaration requires an initializer`, bare)
}
const declaration = (word, kind, at) => {
  const node = declarators(loc([word], at), kind)
  initialized(node)
  ends()
  return node
}
const resource = (at, slot, later) => {
  const node = loc(['using'], at)
  listOnly('using', slot, at)
  if (later) checkAwait(at)
  if (!scope.up) { if (goal === 'script') fail('using declaration is not allowed at Script top level', at); ofModules() }
  if (scope.clauses) fail("a using declaration in a clause of a `switch` stands in a block", at)
  declarators(node, LEXICAL)
  initialized(node)
  ends()
  return later ? loc(['await', node], at) : node
}
const checkAwait = (at) => {
  if (!(inside & ASYNC || inside & TOP && goal !== 'script')) fail('`await` stands in an async function or at the top of a module', at)
  if (inside & TOP) ofModules()
  awaited = at
}

// ── Loops over a head ──

const forAt = (at) => {
  looped(at)
  space()
  const later = wordAt('await')
  if (later) { checkAwait(idx); seek(idx + 5) }
  if (space() !== 40) unexpected("'('")
  open()
  inBlock()
  const c = space(), from = idx
  let node = null, kind = 0
  noIn = true
  if (c !== 59) {
    node = headed(from)
    if (node === null) { cover = -1; node = expr(0); if (node === undefined) unexpected('an expression') }
    else kind = 1
  }
  noIn = false
  space()
  const over = idx, op = wordAt('of') ? 'of' : wordAt('in') ? 'in' : ''
  if (later && op !== 'of') fail('`for await` takes a target or one uninitialized binding, then `of`')
  if (op === '') {
    if (kind) initialized(node)
    firm()
    semicolon()
    const test = space() === 59 ? null : value(0)
    semicolon()
    const last = space() === 41 ? null : value(0)
    node = loc([';', node, test, last], over)
  } else {
    seek(over + 2)
    let first = null
    if (kind) {
      const list = node[0] === 'await' ? node[1] : node, a = list[1], given = Array.isArray(a) && a[0] === '='
      if (list[0] === 'using' && op === 'in') fail('a using declaration is not one of a for-in head', from)
      const one = 'for-in/of lexical declaration must have one uninitialized binding'
      if (list.length > 2 || given && (op === 'of' || list[0] !== 'var' || typeof a[1] !== 'string')) fail(one, from)
      if (given) { strictly(one, from); first = a; list[1] = a[1] }
      unvalued(list[1], from)
    } else {
      cover = -1
      if (op === 'of' && !later && node === 'async' && wordAt('async', from)) fail("for-of assignment target cannot be the bare identifier 'async'", from)
      if (op === 'of' && wordAt('let', from)) fail("for-of assignment target cannot start with 'let'", from)
      settle(node, 0, from)
    }
    let source = value(op === 'of' ? COMMA : 0)
    if (space() === 44) fail('for-of iteration expression cannot be an unparenthesized comma expression')
    // `for (var x = 1 in o)` (B.3.5): the initializer runs ahead of the object
    if (first !== null) source = loc([',', first, ...(source[0] === ',' ? source.slice(1) : [source])], over)
    node = loc([op, node, source], over)
  }
  shut(41)
  node = loc([later ? 'for await' : 'for', node, round()], at)
  scope = scope.up
  return node
}
const semicolon = () => {
  if (space() !== 59) unexpected('one of the two semicolons of a `for` header')
  seek(idx + 1)
}
// The declaration a head begins with, null where it begins with an expression.
const headed = (at) => {
  const word = wordAt('var') ? 'var' : wordAt('const') ? 'const' : wordAt('let') && lets(at + 3, LIST) ? 'let'
    : wordAt('using') && uses(at + 5, true) ? 'using' : ''
  if (word !== '') { seek(at + word.length); return declarators(loc([word], at), word === 'var' ? VAR : LEXICAL) }
  if (!wordAt('await')) return null
  seek(at + 5)
  const yes = awaitsUsing()
  if (!yes) { seek(at); return null }
  checkAwait(at)
  space()
  seek(idx + 5)
  return loc(['await', declarators(loc(['using'], at), LEXICAL)], at)
}

// ── Modules ──

// The names the source exports, and those of its own it needs for that, each with where it is asked.
let taken = null, needed = []
const moduleOnly = (what, at, slot) => {
  if (slot !== LIST || scope.up) fail(`${what} declaration must be at module top level`, at)
  if (goal === 'script') fail('import/export declarations require sourceType: module', at)
  ofModules()
}
const exported = (name, at) => {
  if (taken.has(name)) fail(`duplicate export '${name}'`, at)
  taken.add(name)
}
const wordNext = (word) => {
  space()
  if (!wordAt(word)) unexpected('`' + word + '`')
  seek(idx + word.length)
}
// The name of a binding in another module: a name, or a string (16.2.2 ModuleExportName).
const outerName = () => {
  const c = space(), at = idx
  if (c === 34 || c === 39) {
    const text = readString(true)
    if (!wellFormed(text)) fail('the name of an export holds no half of a surrogate pair', at)
    return [, text]
  }
  return nameHere()
}
const isolated = (name, at) => {                  // (a module's code is strict)
  const tight = strict
  strict = true
  identifier(name, at)
  bind(name, LEXICAL, at)
  strict = tight
}
// The specifier of a module, put behind `node`'s own children.
const specified = (node, at) => {
  const c = space()
  if (c !== 34 && c !== 39) unexpected("a module's specifier")
  node.push([, readString(true)])
  space()
  if (wordAt('with') && cur.charCodeAt(ahead(idx + 4)) === 123) fail('import attributes `with { … }` are not supported')
  return loc(node, at)
}
// `… from 'path'`, `what` ahead of it.
const ofModule = (what) => {
  space()
  const at = idx
  wordNext('from')
  return specified(['from', what], at)
}
const importDeclaration = (at, slot) => {
  moduleOnly('import', at, slot)
  const node = loc(['import'], at)
  let c = space(), whole = node
  if (c === 34 || c === 39) specified(node, at)
  else {
    // `a`, `* as a`, `{ … }`, or the first of them and one of the others
    if (begins(c)) {
      const name = ownName()
      if (space() === 44) { node.push(name); whole = loc([',', node], idx); seek(idx + 1) }
      else node.push(ofModule(name))
    }
    c = space()
    const here = idx
    if (whole !== node || node.length < 2) {
      if (c === 42) { seek(here + 1); wordNext('as'); whole.push(ofModule(loc(['as', '*', ownName()], here))) }
      else if (c === 123) { open(); whole.push(ofModule(loc(['{}', packed(listed(125, imported))], here))) }
      else unexpected("a name, '*' or '{'")
    }
  }
  ends()
  return whole
}
// The name an import binds here.
const ownName = () => {
  space()
  const at = idx, name = nameHere()
  isolated(name, at)
  return name
}
const imported = () => {
  space()
  const at = idx, name = outerName()
  space()
  const from = idx
  if (wordAt('as')) { seek(from + 2); return loc(['as', name, ownName()], from) }
  if (typeof name !== 'string') unexpected('`as`')
  isolated(name, at)
  return name
}
const exportDeclaration = (at, slot) => {
  moduleOnly('export', at, slot)
  const c = space(), here = idx, word = begins(c) ? readName() : ''
  let node
  if (c === 42) {
    seek(here + 1)
    space()
    if (wordAt('as')) { seek(idx + 2); node = loc(['as', '*', outName()], here) }
    node = ofModule(node ?? '*')
    ends()
  } else if (c === 123) {
    open()
    locals.length = 0
    node = loc(['{}', packed(listed(125, given))], here)
    space()
    if (wordAt('from')) node = ofModule(node)
    else for (let i = 0; i < locals.length; i += 2) {
      if (typeof locals[i] !== 'string') fail('a string names a binding of another module: `from` is missing', locals[i + 1])
      identifier(locals[i], locals[i + 1])
      needed.push(locals[i], locals[i + 1])
    }
    ends()
  } else if (word === 'default' && !escaped) node = loc(['default', byDefault(here)], here)
  else if (escaped || (node = declared(word, here)) === undefined) unexpected('a declaration, `default`, `*` or `{`', here)
  return loc(['export', node], at)
}
// What `export default` stands before: a declaration, which may have no name, or an expression.
const byDefault = (at) => {
  exported('default', at)
  space()
  const from = idx
  if (wordAt('function')) { seek(from + 8); return functionAt(from, false, true, true) }
  if (wordAt('class')) { seek(from + 5); return classAt(from, true, true) }
  const after = wordAt('async') ? ahead(from + 5, true) : -1
  if (after >= 0 && wordAt('function', after)) { seek(after + 8); return functionAt(from, true, true, true) }
  const node = value(COMMA)
  ends()
  return node
}
// What is exported of a declaration, of `word`.
const declared = (word, at) => {
  switch (word) {
    case 'var': return declaration(word, VAR | EXPORTED, at)
    case 'let': case 'const': return declaration(word, LEXICAL | EXPORTED, at)
    case 'function': case 'class': case 'async': {
      const node = keyword(word, at, LIST)
      if (node !== undefined) exported(node[0] === 'async' ? node[1][1] : node[1], at)
      return node
    }
  }
}
// The name something is exported by.
const outName = () => {
  space()
  const at = idx, name = outerName()
  exported(typeof name === 'string' ? name : name[1], at)
  return name
}
// `a`, `a as b` of an export list. The bindings it names, and where, are the module's own where no `from` follows.
const locals = []
const given = () => {
  space()
  const at = idx, name = outerName()
  locals.push(name, at)
  space()
  const from = idx
  if (wordAt('as')) { seek(from + 2); return loc(['as', name, outName()], from) }
  exported(typeof name === 'string' ? name : name[1], at)
  return name
}

// ── A source ──

let tree = null
const enter = () => {
  tree = statements(true, true)
  if (idx < cur.length) unexpected('a statement')
  if (octalAt >= 0) inModule('strict code has no octal number or escape with a leading zero', octalAt)
  const names = scope.names
  for (let i = 0; i < needed.length; i += 2) if (!names || !names.has(needed[i])) fail(`export '${needed[i]}' has no local binding`, needed[i + 1])
}

/** Read a source to its tree, `[';']` for an empty one. `sourceType` is its goal: 'module', 'script', or 'jz' for one or the
 *  other; `base` where it starts among the compile's sources (tokens.js begin). */
export const program = (src, sourceType, base) => {
  begin(base)
  goal = sourceType
  inside = TOP
  strict = goal === 'module'
  module = noIn = renamed = false
  labels = privates = tree = null
  scope = { up: null, names: null, own: true, clauses: false }
  taken = new Set()
  needed = []
  brackets.length = 0
  cover = done = twice = weak = yielded = awaited = awaitNamed = doubtAt = -1
  owner = ''
  const hooks = [core.space, core.operand, core.step, core.enter]
  core.space = space
  core.operand = operand
  core.step = step
  core.enter = enter
  try { core(src) } finally {
    core.space = hooks[0]
    core.operand = hooks[1]
    core.step = hooks[2]
    core.enter = hooks[3]
  }
  return tree ?? [';']
}
