/**
 * jz's parser: a source's text to its tree (grammar.js), its long chains as lists (list-form.js), its private names
 * spelled apart (private-names.js), its positions placed among the compile's; and the words for a nesting too deep.
 *
 * @module parse
 */
import { cur, idx } from 'subscript/parse'
import { here, registerResetHook, where } from './ctx.js'
import { brackets, program } from './grammar.js'
import { listForm, restartNames } from './list-form.js'
import { restartPrivateNames, spellPrivateNames } from './private-names.js'

// Positions (ctx.js): a bundled module's shift past the sources before it;
// a source the compiler writes (base null) keeps none.
const place = (node, base) => {
  if (!Array.isArray(node)) return
  if (typeof node.loc === 'number') node.loc = base == null ? undefined : node.loc + base
  for (let i = 1; i < node.length; i++) place(node[i], base)
}

// A stack overflow: V8's, SpiderMonkey's, and a regular expression's in V8.
export const overflowed = (e) => (e?.name === 'RangeError' || e?.name === 'InternalError') && /call stack|recursion/i.test(e.message) ||
  e?.name === 'SyntaxError' && /: Stack overflow$/.test(e.message)
// The reader recurses a few frames a level of the source's nesting: a nesting
// past what the stack holds is named where the reader stood, by the brackets
// left open, or by the operator that repeats most in the text it read on its
// way there.
const OPERATOR = /=>|\*\*|\?\?|\?\.|\.\.\.|[!~?]|\b(?:typeof|void|delete|await|yield|new)\b|[-+*\/%<>&|^=]+/g
const repeated = (text) => {
  const count = new Map()
  let best = null, most = 0
  for (const m of text.matchAll(OPERATOR)) {
    const k = (count.get(m[0]) ?? 0) + 1
    count.set(m[0], k)
    if (k > most) { most = k; best = m[0] }
  }
  return best
}
const OPERATOR_IS = { '=>': 'function', '?': 'conditional ?:', '!': 'unary !', '~': 'unary ~', typeof: 'unary typeof', void: 'unary void', delete: 'unary delete', await: 'unary await', yield: 'yield', new: 'new' }
// What the reader stood in where the stack ran out.
const nestedIn = () => {
  const n = brackets.length, op = repeated(cur.slice(Math.max(0, idx - 400), idx))
  if (n > 64) { const at = brackets[n - 1]; return `${n} brackets open, the innermost \`${cur[at < 0 ? -1 - at : at]}\`` }
  return op ? `${OPERATOR_IS[op] ?? `\`${op}\``} the most on the way in` : ''
}
// The construct a node is, in words, for the error that names a nesting too deep.
const UNARY = new Set(['-', '+', '!', '~', 'typeof', 'void', 'delete', 'await', 'yield', '...', 'new'])
const constructOf = (n) => {
  const op = n[0]
  if (op === '[]') return n.length === 2 ? 'array literal' : 'index'
  if (op === '()') return n.length === 2 ? 'parentheses' : 'call'
  if (op === '{}') return 'braces'
  if (op === '=>' || op === 'function' || op === 'function*') return 'function'
  if (op === '?') return 'conditional ?:'
  if (op === 'if' || op === 'for' || op === 'while' || op === 'do' || op === 'switch' || op === 'try') return `${op} statement`
  if (n.length === 2 && UNARY.has(op)) return `unary ${op}`
  if (op === ';') return 'statement list'
  return typeof op === 'string' ? `\`${op}\`` : 'literal'
}
/** The deepest point of a source's tree: its depth, the construct that repeats
 *  most on the way to it and the position of its outermost one. Null when the
 *  source does not parse. Where this parse runs out of stack itself, its error
 *  is the nesting named, and is thrown: the compile's own parse held, and the
 *  engine dropped the frames it had compiled when a later walk overflowed. */
export function nestingOf(src, sourceType, base) {
  let ast
  try { ast = parse(src, sourceType, base) } catch (e) { if (/^nesting too deep/.test(e.message)) throw e; return null }
  return deepest(ast)
}
// (the walk keeps its own stack)
const deepest = (ast) => {
  const nodes = [], parents = [], depths = []
  const st = [ast, -1, 1]
  let best = -1
  while (st.length) {
    const d = st.pop(), p = st.pop(), n = st.pop()
    const id = nodes.length
    nodes.push(n); parents.push(p); depths.push(d)
    if (best < 0 || d > depths[best]) best = id
    for (let i = n.length - 1; i >= 1; i--) if (Array.isArray(n[i])) st.push(n[i], id, d + 1)
  }
  if (best < 0) return null
  const path = []
  for (let k = best; k >= 0; k = parents[k]) path.push(nodes[k])
  path.reverse()
  // the construct that repeats most, a list's or a grouping's only where no other does
  const count = new Map()
  for (const n of path) { const c = constructOf(n); count.set(c, (count.get(c) ?? 0) + 1) }
  let construct = null, most = 0
  for (const [c, k] of count) if (c !== 'statement list' && c !== 'parentheses' && c !== '`,`' && k > most) { construct = c; most = k }
  if (!construct) for (const [c, k] of count) if (k > most) { construct = c; most = k }
  const first = path.find(n => constructOf(n) === construct && typeof n.loc === 'number')
  return { depth: depths[best], construct, loc: first ? first.loc : null }
}

/** Source text to its AST. `sourceType` is the source's goal: 'module', 'script', or 'jz' for one or the other
 *  (grammar.js). `base` places the source among the compile's (ctx.js addSource): 0 for the program, null for
 *  text the compiler wrote. */
export const parse = (src, sourceType = 'jz', base = 0) => {
  if (typeof src !== 'string') throw new Error(`a source is a string; got ${src === null ? 'null' : ArrayBuffer.isView(src) ? 'bytes (read the file as text)' : typeof src}`)
  // A leading `#!` line is a comment (12.5). Blanked, not cut, so every offset still indexes the source as written.
  if (src.charCodeAt(0) === 35 && src.charCodeAt(1) === 33) src = src.replace(/^#![^\n\r\u2028\u2029]*/, text => ' '.repeat(text.length))
  let read = null
  try {
    // a long chain as a list (src/list-form.js), before any walk recurses down it
    const ast = listForm(read = program(src, sourceType, base))
    if (src.includes('#')) spellPrivateNames(ast)
    if (base !== 0) place(ast, base)
    return ast
  } catch (e) {
    if (!overflowed(e)) throw e
    const n = read === null ? null : deepest(read)
    const what = n ? `${n.depth} levels, ${n.construct} the most of them` : nestedIn()
    throw SyntaxError(`nesting too deep to parse${what && `: ${what}`}${where(base == null ? here() : base + (n ? n.loc ?? 0 : idx))}`, { cause: e })
  }
}

// the names list-form.js and private-names.js mint are a compile's own
registerResetHook(restartNames)
registerResetHook(restartPrivateNames)
