/**
 * Renaming a name through a tree.
 * @module prepare/rename
 */

import { copyNode, withLoc, collectParamNames, extractParams, MUTATE_OPS } from '../ast.js'
import { err } from '../ctx.js'

// Every occurrence of a name as an identifier takes its new name: what binds it
// (a declaration, a parameter, a function's or a class's own name) and what
// reads it, in every scope of the tree alike. Renamed so, each occurrence binds
// as it did, provided the new name occurs nowhere in the tree and the tree
// reads no binding of the old name from outside it.
//
// What spells the same text and is no identifier stays: a property after `.`,
// a key before `:` (an object's, a class's, a label), an accessor's name, a
// field's, a label a `break` or `continue` names, a literal, a regex. A
// shorthand property is its key and a reference at once (`{ a }` in an object
// or a pattern): the key stays and the reference is renamed (`{ a: a2 }`).
//
// Braces hold an object or a pattern where an expression stands and statements
// where a statement stands (prepare/handlers.js decides the same way), so the
// walk carries which of the two it is in.

const FN = new Set(['function', 'function*'])
// statements whose operands from `from` on are statements too
const STMT_FROM = { if: 2, while: 2, for: 2, 'for await': 2, switch: 2, function: 3, 'function*': 3, try: 1, catch: 2, finally: 1, default: 1, case: 2, with: 2 }
// a module's own forms name bindings by a grammar of their own (`export { a as b }`)
const MODULE_FORM = new Set(['import', 'export', 'from', 'as'])

/** `node` with each identifier `map` holds under its new name. `stmt`: the node stands where a statement does. */
export function rename(node, map, stmt = true) { return withLoc(renameNode(node, map, stmt), node) }

function renameNode(node, map, stmt) {
  if (typeof node === 'string') return map.get(node) ?? node
  if (!Array.isArray(node)) return node
  const op = node[0]
  if (op == null || op === 'str' || op === '//' || op === 'break' || op === 'continue') return node
  if (MODULE_FORM.has(op)) err(`\`${op}\` inside a function or a block is not supported: a module's imports and exports stand at its top level`)
  const expr = (n) => rename(n, map, false), st = (n) => rename(n, map, true)
  if (op === '{}' && !stmt) return ['{}', ...node.slice(1).map(n => members(n, map))]
  if (op === 'class') return [op, expr(node[1]), expr(node[2]), classBody(node[3], map)]
  return mapOperands(node, stmt, expr, st)
}

// What stands at operand `i`: a statement, an expression, or a property's name, a key or a label, which are neither.
const TEXT = 0, EXPR = 1, STMT = 2
const isBlock = (n) => Array.isArray(n) && n[0] === '{}'
const standsAt = (node, i, stmt) => {
  const op = node[0], of = (is) => is ? STMT : EXPR
  if (op === '.' || op === '?.') return i === 1 ? EXPR : TEXT
  if (op === ';' || op === '{}') return of(stmt)
  // a label where a statement stands, a pair of an object or a class elsewhere
  if (op === ':' || op === 'get' || op === 'set') return i === 1 ? typeof node[1] === 'string' ? TEXT : EXPR : of(op === ':' ? stmt : i === node.length - 1)
  if (op === '=>' || op === 'static') return of(i === node.length - 1 && isBlock(node[i]))
  return of(op === 'do' ? i === 1 : i >= STMT_FROM[op])
}
/** `node` with each operand that is an expression through `expr` and each that is a statement through `st`, the node
 *  itself where neither changes one. `stmt`: the node stands where a statement does. */
export function mapOperands(node, stmt, expr, st) {
  let out = node
  for (let i = 1; i < node.length; i++) {
    const at = standsAt(node, i, stmt), c = at === TEXT ? node[i] : at === STMT ? st(node[i]) : expr(node[i])
    if (c !== node[i]) { if (out === node) out = copyNode(node); out[i] = c }
  }
  return out
}

// An object's or a pattern's members: a shorthand is its key and a reference.
const members = (n, map) => {
  if (typeof n === 'string') return map.has(n) ? [':', n, map.get(n)] : n
  if (!Array.isArray(n)) return n
  if (n[0] === ',') return withLoc([',', ...n.slice(1).map(m => members(m, map))], n)
  // `{ a = 1 }` of a pattern: the key, and the reference with its default
  if (n[0] === '=' && typeof n[1] === 'string' && map.has(n[1])) return withLoc([':', n[1], ['=', map.get(n[1]), rename(n[2], map, false)]], n)
  return rename(n, map, false)
}

// A class's members: a field's name is no identifier (`x = 1`, `x`, `static x = 1`).
const classBody = (body, map) => {
  if (!Array.isArray(body)) return body
  if (body[0] === ';') return withLoc([';', ...body.slice(1).map(m => classMember(m, map))], body)
  return classMember(body, map)
}
const classMember = (m, map) => {
  if (!Array.isArray(m)) return m
  const key = (k) => typeof k === 'string' ? k : rename(k, map, false)
  if (m[0] === 'static') return withLoc(['static', Array.isArray(m[1]) && m[1][0] === '{}' ? rename(m[1], map, true) : classMember(m[1], map)], m)
  if (m[0] === '=') return withLoc(['=', Array.isArray(m[1]) && m[1][0] === 'static' ? ['static', key(m[1][1])] : key(m[1]), rename(m[2], map, false)], m)
  return rename(m, map, false)
}

// `this` is the receiver of the function it stands in, through that function's arrows: a function, a
// class and an accessor of an object bind their own. What spells the word and is no reference stays, as
// a name's does above: a property, a key, a label, an accessor's name, a literal's text, a regex's.
const OWN_THIS = new Set(['function', 'function*', 'class'])
const noThis = (op) => op == null || op === 'str' || op === '//' || OWN_THIS.has(op)
/** Whether `node` reads the `this` of where it stands. */
export function usesThis(node) {
  if (node === 'this') return true
  if (!Array.isArray(node) || noThis(node[0])) return false
  const op = node[0]
  if (op === '.' || op === '?.') return usesThis(node[1])
  // (a computed key or name is read where the object is made; an accessor's parameters and body are its own)
  if (op === ':') return Array.isArray(node[1]) && usesThis(node[1]) || usesThis(node[2])
  if (op === 'get' || op === 'set') return Array.isArray(node[1]) && usesThis(node[1])
  // (a list of nodes, a lowering's statements, has a node where an operator stands)
  for (let i = Array.isArray(op) ? 0 : 1; i < node.length; i++) if (usesThis(node[i])) return true
  return false
}
/** `node` with that `this` read as `to`: a name, or what makes the node of each read, told whether
 *  the read is of a member of it (`this.x`, `this[k]`: what throws where `this` is undefined). What a
 *  node rewrites to stands at its source position (ast.js withLoc). */
export function renameThis(node, to) { return withLoc(renameThisNode(node, to), node) }
function renameThisNode(node, to) {
  if (node === 'this') return typeof to === 'function' ? to(false) : to
  if (!Array.isArray(node) || noThis(node[0])) return node
  const op = node[0]
  // (the target of an assignment, an update or a `for…in`'s head is no read of it: `this++`, an early error, stays the word it is)
  if (MUTATE_OPS.has(op) && node[1] === 'this') return [op, 'this', ...node.slice(2).map(n => renameThis(n, to))]
  if (op === 'for' && Array.isArray(node[1]) && (node[1][0] === 'in' || node[1][0] === 'of') && node[1][1] === 'this')
    return [op, [node[1][0], 'this', renameThis(node[1][2], to)], ...node.slice(2).map(n => renameThis(n, to))]
  if ((op === '.' || op === '[]' && node.length === 3) && node[1] === 'this' && typeof to === 'function') return [op, to(true), op === '.' ? node[2] : renameThis(node[2], to)]
  if (op === '.' || op === '?.') return [op, renameThis(node[1], to), node[2]]
  if (op === ':') return [op, Array.isArray(node[1]) ? renameThis(node[1], to) : node[1], renameThis(node[2], to)]
  if (op === 'get' || op === 'set') return Array.isArray(node[1]) ? [op, renameThis(node[1], to), ...node.slice(2)] : node
  return node.map((n, i) => i || Array.isArray(n) ? renameThis(n, to) : n)
}

// A function no call hands a receiver: a declaration every mention of which calls it (`f(…)`: never
// `new f`, `f.call`, a value handed on, an export), and a function called where it is written
// (`(function () { … })()`). In a module's strict code such a call binds no receiver (ECMA-262 10.2.1.2
// OrdinaryCallBindThis): the function's own `this` is undefined, read as `to` reads the module's.
// A mention is the name spelled anywhere but as a property or in a literal: one too many counted
// (a key, a label, another scope's binding of the name) only leaves a function as it was.
const mentions = (node, visit) => {
  if (typeof node === 'string') visit(node)
  else if (Array.isArray(node) && node[0] != null && node[0] !== 'str' && node[0] !== '//')
    for (let i = 1; i < node.length; i++) if (i !== 2 || node[0] !== '.' && node[0] !== '?.') mentions(node[i], visit)
}
const declares = (n) => Array.isArray(n) && n[0] === 'function' && typeof n[1] === 'string' && n[1] !== ''
// (a declaration stands as a statement: in a list or a block, or as the one statement of a function's body)
const statementOf = (parent, i) => parent == null || parent[0] === ';' || parent[0] === '{}' || (parent[0] === 'function' || parent[0] === 'function*') && i === 3
export function receiverless(ast, to) {
  const decls = new Map(), calls = new Map(), spelled = new Map()
  const count = (m, k) => m.set(k, (m.get(k) ?? 0) + 1)
  const census = (n, parent, i) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str' || n[0] === '//') return
    if (declares(n) && statementOf(parent, i)) count(decls, n[1])
    if (n[0] === '()' && n.length === 3 && typeof n[1] === 'string' && parent?.[0] !== 'new') count(calls, n[1])
    for (let j = 1; j < n.length; j++) census(n[j], n, j)
  }
  census(ast, null, 0)
  mentions(ast, k => count(spelled, k))
  const only = new Set()
  for (const [name, d] of decls) if (spelled.get(name) === d + (calls.get(name) ?? 0)) only.add(name)
  const names = (name, f) => { let found = false; mentions([';', f[2], f[3]], k => { if (k === name) found = true }); return found }
  const own = (f) => usesThis(f[2]) || usesThis(f[3]) ? withLoc([f[0], f[1], renameThis(f[2], to), renameThis(f[3], to)], f) : f
  // (a function called where it is written, its name no value of its own body's)
  const written = (c) => Array.isArray(c) && c[0] === '()' && c.length === 2 ? written(c[1]) : Array.isArray(c) && c[0] === 'function' && (!c[1] || !names(c[1], c)) ? c : null
  const walk = (n, parent, i) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str' || n[0] === '//') return n
    let out = n
    for (let j = 1; j < n.length; j++) { const c = walk(n[j], n, j); if (c !== n[j]) { if (out === n) out = withLoc(n.slice(), n); out[j] = c } }
    if (declares(out) && statementOf(parent, i) && only.has(out[1])) return own(out)
    if (out[0] === '()' && out.length === 3 && parent?.[0] !== 'new') {
      const f = written(out[1])
      if (f) { const g = own(f); if (g !== f) { const put = (c) => c === f ? g : withLoc(['()', put(c[1])], c); out = withLoc(['()', put(out[1]), out[2]], out) } }
    }
    return out
  }
  return walk(ast, null, 0)
}

/** How many times each name stands as an identifier in the tree, added to `out` (a shorthand property counts once). */
export const identifiers = (node, out, stmt = true) => {
  const add = (k) => { out.set(k, (out.get(k) ?? 0) + 1) }
  renameNode(node, { get: (k) => { add(k) }, has: (k) => { add(k); return false } }, stmt)
  return out
}
/** How many times `name` stands as an identifier in the tree. */
export const occurs = (node, name, stmt = true) => {
  let n = 0
  const seen = { get: (k) => { if (k === name) n++ }, has: (k) => { if (k === name) n++; return false } }
  renameNode(node, seen, stmt)
  return n
}

// A name is free in a tree where an occurrence of it binds to nothing the tree declares:
// asked of the tree with the name's identifiers marked (the walk above tells an identifier
// from a property, a key or a label), where what is left to know is what declares.
const MARK = '\u0000free'
const bindsMark = (pattern) => collectParamNames([pattern]).has(MARK)
const takes = (params) => collectParamNames(extractParams(params)).has(MARK)
const declaresMark = (s) => Array.isArray(s) && (
  (s[0] === 'let' || s[0] === 'const' || s[0] === 'var') && s.some((d, i) => i > 0 && bindsMark(d)) ||
  (FN.has(s[0]) || s[0] === 'class') && s[1] === MARK || s[0] === 'async' && declaresMark(s[1]))
const freeMark = (n) => {
  if (n === MARK) return true
  if (!Array.isArray(n)) return false
  const op = n[0]
  if (FN.has(op)) return n[1] !== MARK && !takes(n[2]) && (freeMark(n[2]) || freeMark(n[3]))
  if (op === '=>') return !takes(n[1]) && (freeMark(n[1]) || freeMark(n[2]))
  if (op === 'class' && n[1] === MARK) return false
  if (op === 'catch' && n[1] != null && bindsMark(n[1])) return false
  // a list's declaration binds the name through the list; a loop's head through its body
  if ((op === ';' || op === '{}') && n.some((s, i) => i > 0 && (declaresMark(s) || Array.isArray(s) && s[0] === ';' && s.some((d, k) => k > 0 && declaresMark(d))))) return false
  if (op === 'for' && Array.isArray(n[1]) && n[1].some((h, i) => i > 0 && declaresMark(h))) return false
  return n.some((c, i) => i > 0 && freeMark(c))
}
const bindsIn = (n) => Array.isArray(n) && (
  FN.has(n[0]) && (n[1] === MARK || takes(n[2])) || n[0] === '=>' && takes(n[1]) || n[0] === 'class' && n[1] === MARK ||
  n[0] === 'catch' && n[1] != null && bindsMark(n[1]) || declaresMark(n) || n.some((c, i) => i > 0 && bindsIn(c)))
/** Whether the tree binds `name` anywhere in it: a declaration, a parameter, a function's or a class's own name, a catch's. */
export const binds = (node, name, stmt = true) => bindsIn(renameNode(node, new Map([[name, MARK]]), stmt))

/** Whether the tree reads or writes a binding of `name` that it does not declare. */
export const free = (node, name, stmt = true) => freeMark(renameNode(node, new Map([[name, MARK]]), stmt))

/** How many times `name` stands in a statement for the binding of the scope the statement is in: under a function or
 *  a block that binds the name it is another's. (A function's own name read in it counts, and what a lone statement
 *  of a body declares: one too many, never one too few.) */
export const loose = (node, name, stmt = true) => spells(node, name) ? looseMarks(renameNode(node, new Map([[name, MARK]]), stmt)) : 0
const lexical = (s) => Array.isArray(s) && s[0] !== 'var' && declaresMark(s)
const hoists = (n) => Array.isArray(n) && !FN.has(n[0]) && n[0] !== '=>' && (n[0] === 'var' ? declaresMark(n) : n.some((c, i) => i > 0 && hoists(c)))
const looseMarks = (n) => {
  if (n === MARK) return 1
  if (!Array.isArray(n)) return 0
  const op = n[0]
  if (FN.has(op) || op === '=>') {
    const params = n[n.length - 2], body = n[n.length - 1]
    return (op !== '=>' && n[1] === MARK ? 1 : 0) + (takes(params) ? 0 : looseMarks(params) + (hoists(body) ? 0 : looseMarks(body)))
  }
  if ((op === ';' || op === '{}') && n.some((s, i) => i > 0 && lexical(s)) || op === 'for' && Array.isArray(n[1]) && n[1].some((h, i) => i > 0 && lexical(h)) ||
    op === 'catch' && n[1] != null && bindsMark(n[1])) return 0
  return n.reduce((k, c, i) => i > 0 ? k + looseMarks(c) : k, 0)
}

/** Whether `name` is spelled anywhere in the tree, as an identifier or as any other text of a node. */
export const spells = (node, name) => node === name || Array.isArray(node) && node.some((n, i) => i > 0 && spells(n, name))
