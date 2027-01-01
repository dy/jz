/**
 * An expression in a statement's place is the statements it stands for, and so is a sequence that
 * nothing of its statement runs ahead of.
 *
 *   w = m * 4, f = e[w]                      w = m * 4; f = e[w]
 *   a && (b = 1, c = 2)                      if (a) { b = 1; c = 2 }
 *   a ? f() : g()                            if (a) f(); else g()
 *   const w = (n = 1, note(), Math.imul)     n = 1; note(); const w = Math.imul
 *   return n = 1, note(), make(n)            n = 1; note(); return make(n)
 *   if (n = 1, note()) go()                  n = 1; if (note()) go()
 *   for (n = 1, note(), i = 0; i < n; i++)   n = 1; note(); for (i = 0; i < n; i++)
 *   (0, Math.imul)(a, b)                     Math.imul(a, b)
 *   x + (note(), read)(a)                    x + (note(), read(a))
 *
 * A minifier writes a list of statements as one expression, and a bundler a call that hands on no
 * receiver as `(0, f)(…)`. What reads a list (a declaration placed at its first write, a binding for
 * each assignment, a guard over the statements after it) found none, and a name bound to a builtin, a
 * function called once and a call of a name, each known by what stands in a declaration, a statement or
 * a call, were behind a comma values of any kind. With the sequence taken apart there is one form of
 * each, and nothing after this asks for a comma.
 *
 * The operands ahead of the last run where they ran: only a sequence its statement evaluates
 * before anything else comes apart. A member read through a comma is called without its
 * receiver, and stays behind one unless its function asks for none.
 *
 * Runs on the source's own forms, ahead of every other lowering.
 *
 * @module prepare/sequences
 */
import { copyNode, isUndefinedLiteral, withLoc } from '../ast.js'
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
  const at = firstAt(s), out = copyNode(s)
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
// (`import a, { b } from 'c'` is spelled with one)
const isSequence = (n) => isArr(n) && n[0] === ',' && !(isArr(n[1]) && n[1][0] === 'import')
const isMember = (n) => isArr(n) && (n[0] === '.' || n[0] === '?.' || n[0] === '[]' && n.length === 3)
const NONE = [null, 0]
const ahead = (list) => list.slice(0, -1).filter(n => !(isArr(n) && (leaf(n) || isUndefinedLiteral(n))))
// (an operand as a statement: a function there would declare its name, an object be a block, a text a directive)
const alone = (n) => {
  const e = bare(n)
  return isArr(e) && (e[0] === '{}' || e[0] === 'async' || e[0] === 'let' || FNS.has(e[0]) || (e[0] == null || e[0] === 'str') && typeof e[1] === 'string') ? withLoc(['()', e], n) : e
}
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
/** A choice whose value nothing reads as the statement it is, or null. */
const chosen = (s) => {
  const n = bare(s)
  if (!isArr(n)) return null
  if (n[0] === '&&' && n.length === 3) return withLoc(['if', n[1], alone(n[2])], n)
  if (n[0] === '||' && n.length === 3) return withLoc(['if', ['!', n[1]], alone(n[2])], n)
  return n[0] === '?' ? withLoc(['if', n[1], alone(n[2]), alone(n[3])], n) : null
}
const never = () => false
/** `s` as the statements it is, added to `out`. `plain`: whether a member's function asks for no receiver. */
export const statements = (s, out = [], plain = never) => {
  let parts = split(s, plain)
  if (!parts) { const one = chosen(s); if (one) parts = [one] }
  if (!parts) { const one = declarations(s); if (one?.some((d, i) => i > 0 && split(d, plain))) parts = one }
  if (parts) for (const p of parts) statements(p, out, plain)
  else out.push(s)
  return out
}

// The namespaces whose functions ask for no receiver (`(0, Promise.resolve)(x)` throws).
const STATICS = new Set(['Math', 'Number', 'Object', 'Array', 'String', 'JSON', 'Reflect', 'BigInt', 'Atomics', 'ArrayBuffer', 'Date', 'console'])
// (an arm or a loop's body is a block where it is several statements)
const ARMED = new Set(['if', 'for', 'for await', 'while', 'do', ':'])
/** `n` with each part `f` changes, the node itself where it changes none. */
const mapped = (n, f) => {
  let out = n
  for (let i = 1; i < n.length; i++) { const c = f(n[i], i); if (c !== n[i]) { if (out === n) out = copyNode(n); out[i] = c } }
  return out
}

/** The module with each expression in a statement's place as the statements it is, and each call through a sequence a call of what it names. */
export function sequences(ast) {
  const root = isArr(ast) && ast[0] === ';' ? ast.slice(1) : [ast], bound = new Map()
  const isForm = (s) => isArr(s) && (s[0] === 'import' || s[0] === ',' && !isSequence(s) || s[0] === 'export' && isArr(s[1]) && (s[1][0] === '{}' || s[1][0] === 'from'))
  // (a namespace the module binds itself is an object of its own)
  const isBound = (name) => {
    if (!bound.has(name)) bound.set(name, root.some(s => isForm(s) ? spells(s, name) : binds(isArr(s) && s[0] === 'export' ? s[1] : s, name)))
    return bound.get(name)
  }
  const plain = (m) => m[0] === '.' && STATICS.has(m[1]) && !isBound(m[1])

  const ex = (n) => inside(n, false)
  // One statement's place: a list, a body, an arm.
  const st = (n) => {
    if (leaf(n)) return n
    const own = n[0] === ';' ? n.slice(1) : [n], list = []
    for (const s of own) statements(s, list, plain)
    for (let i = 0; i < list.length; i++) list[i] = inside(list[i], true)
    if (list.length === own.length && list.every((s, i) => s === own[i])) return n
    return n[0] !== ';' && list.length === 1 ? list[0] : withLoc([';', ...list], n)
  }
  const arm = (n) => { const s = st(n); return s !== n && s[0] === ';' ? withLoc(['{}', s], n) : s }
  // A sequence in parentheses: a literal ahead of the last does nothing. `kept`: read for its value alone, behind a comma still.
  const paren = (n, kept) => {
    const list = n[1].slice(1).map(ex), lead = ahead(list), last = list[list.length - 1]
    return !lead.length && !kept ? held(last) : ['()', [',', ...lead.length ? lead : [NONE], last]]
  }
  const value = (n) => { const s = bare(n); return isSequence(s) ? paren(['()', s], true) : ex(n) }
  const call = (n, s) => {
    const last = s[s.length - 1]
    if (isMember(last) && !plain(last)) return mapped(n, (c, i) => i === 1 ? value(c) : ex(c))
    const list = s.slice(1).map(ex), lead = ahead(list), direct = ['()', held(list[list.length - 1]), ex(n[2])]
    return withLoc(lead.length ? ['()', [',', ...lead, direct]] : direct, n)
  }
  const inside = (n, stmt) => {
    if (leaf(n) || isForm(n)) return n
    const op = n[0]
    if (op === 'export') return mapped(n, d => d[0] === 'default' ? mapped(d, v => inside(v, FNS.has(v?.[0]))) : inside(d, true))
    if (op === '()' && n.length === 2 && isSequence(n[1])) return withLoc(paren(n, false), n)
    if (op === '()' && n.length === 3) { const s = bare(n[1]); if (isSequence(s)) return call(n, s) }
    // (the callee `new` takes is no call's)
    if (op === 'new' && isArr(n[1]) && n[1][0] === '()' && n[1].length === 3) return mapped(n, c => mapped(c, ex))
    if (op === '?.()' || op === '``' || op === 'delete' || op === 'typeof') return mapped(n, (c, i) => i === 1 ? value(c) : ex(c))
    // (a clause is none of its own)
    if (op === 'switch') return mapped(n, (c, i) => inside(c, i > 1))
    return mapOperands(n, stmt, ex, ARMED.has(op) ? arm : st)
  }
  return st(ast)
}
