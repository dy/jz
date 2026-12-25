/**
 * A sequence that nothing runs ahead of is statements.
 *
 *   const w = (n = 1, note(), Math.imul)     n = 1; note(); const w = Math.imul
 *   return n = 1, note(), make(n)            n = 1; note(); return make(n)
 *   if (n = 1, note()) go()                  n = 1; if (note()) go()
 *   for (n = 1, note(), i = 0; i < n; i++)   n = 1; note(); for (i = 0; i < n; i++)
 *   (0, Math.imul)(a, b)                     Math.imul(a, b)
 *   x + (note(), read)(a)                    x + (note(), read(a))
 *
 * A minifier writes statements as operands of a comma, and a bundler a call that hands on
 * no receiver as `(0, f)(…)`. A name bound to a builtin, a function called once and a call
 * of a name are each known by what stands in a declaration, a statement or a call; behind a
 * comma each was a value of any kind, its call one through a table. With the sequence taken
 * apart there is one form of each, and nothing after this asks for a comma.
 *
 * The operands ahead of the last run where they ran: only a sequence its statement evaluates
 * before anything else comes apart. A member read through a comma is called without its
 * receiver, and stays behind one unless its function asks for none.
 *
 * Runs on the source's own forms, ahead of every other lowering.
 *
 * @module prepare/sequences
 */
import { T, isUndefinedLiteral, withLoc } from '../ast.js'
import { mapOperands, binds, spells } from './rename.js'

const isArr = Array.isArray
export const leaf = (n) => !isArr(n) || n[0] == null || n[0] === 'str' || n[0] === '//'
export const FNS = new Set(['=>', 'function', 'function*', 'class', 'get', 'set'])
export const isDecl = (s) => isArr(s) && (s[0] === 'let' || s[0] === 'const' || s[0] === 'var')
export const bare = (n) => { while (isArr(n) && n[0] === '()' && n.length === 2) n = n[1]; return n }

// Which operand a statement or an expression evaluates before it does anything else, 0 for none.
const FIRST = new Set(['()', '.', '?.', '[]', '?', ',', '!', '~', 'void', 'typeof', '||', '&&', '??', '+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>',
  '==', '!=', '===', '!==', '<', '>', '<=', '>=', 'instanceof', 'export', 'default', 'let', 'const', 'var', 'return', 'throw', 'if', 'switch'])
const isPattern = (n) => isArr(n) && (n[0] === '{}' || n[0] === '[]' && n.length === 2)
export const firstAt = (n) => n[0] === '=' ? typeof n[1] === 'string' || isPattern(n[1]) ? 2 : 0 : FIRST.has(n[0]) ? 1 : 0
/** `s` with `value` where the operand `at` it evaluates first stood: a function there is an expression, never a declaration. */
export const put = (s, operand, value) => {
  const at = firstAt(s), out = withLoc(s.slice(), s)
  out[at] = s[at] !== operand ? put(s[at], operand, value) : s[0] === 'default' && isArr(value) && FNS.has(value[0]) ? ['()', value] : value
  return out
}
/** The declarations a declaration of several names is, one a name, or null. */
export const declarations = (s) => {
  if (!isArr(s) || s.length < 2) return null
  if (s[0] === 'export') return declarations(s[1])?.map(p => withLoc(['export', p], s)) ?? null
  return isDecl(s) && s.length > 2 ? s.slice(1).map(d => withLoc([s[0], d], s)) : null
}

// A sequence where one can stand: never a call's arguments or a list's elements, whose comma this is no operand of.
// `import a, { b } from 'c'` is spelled with one. The parser cuts an expression too deep to walk with another, under a
// name of its own: as statements its parts are a chain of bindings, as deep again to a walk that follows a name.
const isImport = (n) => n[0] === 'import' || n[0] === ',' && isArr(n[1]) && n[1][0] === 'import'
const isCut = (n) => isArr(n[1]) && n[1][0] === '=' && typeof n[1][1] === 'string' && n[1][1][0] === T
const isSequence = (n) => isArr(n) && n[0] === ',' && !isImport(n) && !isCut(n)
const isMember = (n) => isArr(n) && (n[0] === '.' || n[0] === '?.' || n[0] === '[]' && n.length === 3)
const NONE = [null, 0]
const ahead = (list) => list.slice(0, -1).filter(n => !(isArr(n) && (leaf(n) || isUndefinedLiteral(n))))
// (an operand as a statement: a function there would declare its name, an object be a block)
const alone = (n) => isArr(n) && (n[0] === '{}' || n[0] === 'async' || FNS.has(n[0])) ? ['()', n] : n
// (an object, a function or a call where parentheses stood keeps them: a statement begins with none, `new` ends at one)
const held = (n) => typeof n === 'string' || isArr(n) && n[0] === '.' ? n : ['()', n]

const headed = (loop) => {
  const head = loop[0] === 'for' && isArr(loop[1]) && loop[1][0] === ';' && loop[1].length === 4 ? loop[1] : null, start = head && bare(head[1])
  if (!head || !isSequence(start)) return null
  const list = start.slice(1)
  return [...ahead(list).map(alone), withLoc(['for', withLoc([';', list[list.length - 1], head[2], head[3]], head), loop[2]], loop)]
}
/** The statements `s` is where a sequence comes first in it, the last of them `s` with the sequence's value, or null. */
const split = (s, plain) => {
  if (isSequence(s)) return [...ahead(s.slice(1)), s[s.length - 1]].map(alone)
  if (leaf(s)) return null
  // a loop runs the first part of its head once, ahead of the rest, and a label is its loop's own
  if (s[0] === ':' && isArr(s[2])) { const parts = headed(s[2]); return parts && [...parts.slice(0, -1), withLoc([':', s[1], parts[parts.length - 1]], s)] }
  if (s[0] === 'for') return headed(s)
  let up = null, outer = null
  for (let n = s, at; !leaf(n) && (at = firstAt(n)); n = n[at]) {
    const paren = n[0] === '()' && n.length === 2
    if (!paren) { up = n; outer = n[at] }
    else if (up === null) outer = n
    if (!isSequence(n[at])) continue
    if (n[0] === '[]' && n.length === 2) return null
    const list = n[at].slice(1), last = list[list.length - 1]
    if (up?.[0] === 'typeof' && typeof last === 'string') return null
    if (up?.[0] === '()' && isMember(last) && !plain(last)) {
      const lead = ahead(list).map(alone)
      return lead.length ? [...lead, put(s, outer, ['()', [',', NONE, last]])] : null
    }
    return [...ahead(list).map(alone), up === null ? alone(last) : put(s, outer, paren ? held(last) : last)]
  }
  return null
}
const never = () => false
/** `s` as the statements it is, added to `out`. `plain`: whether a member's function asks for no receiver. */
export const statements = (s, out = [], plain = never) => {
  let parts = split(s, plain)
  if (!parts) { const one = declarations(s); if (one?.some((d, i) => i > 0 && split(d, plain))) parts = one }
  if (parts) for (const p of parts) statements(p, out, plain)
  else out.push(s)
  return out
}

// (cheap: most programs have none)
const BODIES = new Set([';', 'return', 'throw', 'if', 'switch', 'while', 'for', 'do', ':', 'case', 'default', 'try', 'catch', 'finally'])
const sequenced = (n) => {
  if (leaf(n)) return false
  const op = n[0]
  if (op === '=>') return isArr(n[2]) && n[2][0] === '{}' && isSequence(n[2][1]) || sequenced(n[2])
  if (op === 'function' || op === 'function*') return isSequence(n[3]) || sequenced(n[3])
  if (op === 'for' && isArr(n[1]) && n[1][0] === ';' && isSequence(bare(n[1][1]))) return true
  if (op === '()' && n.length === 2 || BODIES.has(op)) for (let i = 1; i < n.length; i++) if (isSequence(n[i])) return true
  for (let i = 1; i < n.length; i++) if (sequenced(n[i])) return true
  return false
}

// The namespaces whose functions ask for no receiver (`(0, Promise.resolve)(x)` throws).
const STATICS = new Set(['Math', 'Number', 'Object', 'Array', 'String', 'JSON', 'Reflect', 'BigInt', 'Atomics', 'ArrayBuffer', 'Date', 'console'])

/** The module with each sequence that comes first in its statement as the statements it is, and each call through one a call of what it names. */
export function sequences(ast) {
  if (!isSequence(ast) && !sequenced(ast)) return ast
  const root = isArr(ast) && ast[0] === ';' ? ast.slice(1) : [ast], bound = new Map()
  const isForm = (s) => isArr(s) && (isImport(s) || s[0] === 'export' && isArr(s[1]) && (s[1][0] === '{}' || s[1][0] === 'from'))
  // (a namespace the module binds itself is an object of its own)
  const isBound = (name) => {
    if (!bound.has(name)) bound.set(name, root.some(s => isForm(s) ? spells(s, name) : binds(isArr(s) && s[0] === 'export' ? s[1] : s, name)))
    return bound.get(name)
  }
  const plain = (m) => m[0] === '.' && STATICS.has(m[1]) && !isBound(m[1])

  // One statement's place: an arm, a body.
  const st = (n) => {
    if (leaf(n)) return n
    if (n[0] === ';') return withLoc([';', ...n.slice(1).reduce((out, s) => statements(s, out, plain), []).map(s => inside(s, true))], n)
    const list = statements(n, [], plain).map(s => inside(s, true))
    return list.length === 1 ? list[0] : withLoc([';', ...list], n)
  }
  const ex = (n) => inside(n, false)
  // A sequence in parentheses: a literal ahead of the last does nothing. `kept`: read for its value alone, behind a comma still.
  const paren = (n, kept) => {
    const list = n[1].slice(1).map(ex), lead = ahead(list), last = list[list.length - 1]
    return !lead.length && !kept ? held(last) : ['()', [',', ...lead.length ? lead : [NONE], last]]
  }
  const value = (n) => { const s = bare(n); return isSequence(s) ? paren(['()', s], true) : ex(n) }
  const call = (n) => {
    const s = bare(n[1])
    if (!isSequence(s)) return ['()', ex(n[1]), ex(n[2])]
    const last = s[s.length - 1]
    if (isMember(last) && !plain(last)) return ['()', value(n[1]), ex(n[2])]
    const list = s.slice(1).map(ex), lead = ahead(list), direct = ['()', held(list[list.length - 1]), ex(n[2])]
    return lead.length ? ['()', [',', ...lead, direct]] : direct
  }
  const inside = (n, stmt) => {
    if (leaf(n)) return n
    const op = n[0]
    if (isForm(n)) return n
    if (op === 'export') return withLoc(['export', n[1][0] === 'default' ? withLoc(['default', FNS.has(n[1][1]?.[0]) ? inside(n[1][1], true) : ex(n[1][1])], n[1]) : inside(n[1], true)], n)
    if (op === '()' && n.length === 2) return isSequence(n[1]) ? withLoc(paren(n, false), n) : withLoc(['()', ex(n[1])], n)
    if (op === '()' && n.length === 3) return withLoc(call(n), n)
    if (op === 'new' && isArr(n[1]) && n[1][0] === '()' && n[1].length === 3) return withLoc(['new', withLoc(['()', ex(n[1][1]), ex(n[1][2])], n[1])], n)
    if (op === '?.()' || op === '``' || op === 'delete' || op === 'typeof') return withLoc([op, value(n[1]), ...n.slice(2).map(ex)], n)
    // (a clause is none, and a label names one)
    if (op === 'switch') return withLoc([op, ex(n[1]), ...n.slice(2).map(c => inside(c, true))], n)
    if (op === ':' && stmt) { const s = st(n[2]); return withLoc([':', n[1], isArr(s) && s[0] === ';' && n[2][0] !== ';' ? ['{}', s] : s], n) }
    return withLoc(mapOperands(n, stmt, ex, st), n)
  }
  return st(ast)
}
