/**
 * Functions that give a property's attributes and nothing else, dropped with their calls.
 *
 *   function makeEnumerable(proto) {                                  Web IDL has a class's getters enumerable:
 *     for (const k of Object.getOwnPropertyNames(proto)) {            a library's prototypes are walked once,
 *       const d = Object.getOwnPropertyDescriptor(proto, k)           each getter defined again
 *       if (d.get && !d.enumerable) Object.defineProperty(proto, k, { ...d, enumerable: true })
 *     }
 *   }
 *   for (const C of [Gain, Delay]) makeEnumerable(C.prototype)        →  for (const C of [Gain, Delay]) void C
 *
 * The closed model of classes keeps no attribute of a property (README, Property descriptors), so such a call leaves
 * nothing behind but the evaluation of its argument, and asks for no prototype object: the program stays in the
 * closed model, where its classes have layouts. The open model runs it as it is written.
 *
 * @module jzify/attributes
 */
import { moduleStmts, withLoc } from '../src/ast.js'

const isArr = Array.isArray
const ATTRIBUTES = new Set(['enumerable', 'writable', 'configurable'])
const LISTS = new Set(['getOwnPropertyNames', 'keys'])
const TESTS = new Set(['&&', '||', '!', '===', '!==', '==', '!=', '()'])
const listOf = (n) => n == null ? [] : isArr(n) && n[0] === ';' ? n.slice(1) : isArr(n) && n[0] === '{}' ? listOf(n[1]) : [n]
const argsOf = (n) => n == null ? [] : isArr(n) && n[0] === ',' ? n.slice(1) : [n]
/** The arguments of a call of `Object.<member>`, or null. */
const objectCall = (n, member) => isArr(n) && n[0] === '()' && n.length === 3 && isArr(n[1]) && n[1][0] === '.' && n[1][1] === 'Object' && member(n[1][2]) ? argsOf(n[2]) : null

/** Whether a function of one parameter gives attributes to its argument's properties, and does nothing else. */
function setsAttributes(param, body) {
  if (typeof param !== 'string' || !isArr(body)) return false
  // the key a walk is at, the descriptors read of it
  const keys = new Set(), held = new Set()
  const read = (n) => typeof n === 'string' ? keys.has(n) || held.has(n) : !isArr(n) || n[0] == null || n[0] === 'bool' ? true
    : n[0] === '.' ? held.has(n[1]) : TESTS.has(n[0]) && (n[0] !== '()' || n.length === 2) && n.slice(1).every(read)
  const ofKey = (args) => args[0] === param && keys.has(args[1])
  const given = (d) => held.has(d) || isArr(d) && d[0] === '{}' && argsOf(d[1]).every(p => isArr(p) && (p[0] === '...' ? held.has(p[1]) : p[0] === ':' && ATTRIBUTES.has(p[1]) && read(p[2])))
  const stmt = (s) => {
    if (s == null) return true
    if (!isArr(s)) return false
    if (s[0] === ';' || s[0] === '{}') return listOf(s).every(stmt)
    if (s[0] === 'continue' || s[0] === 'break') return s.length === 1
    if (s[0] === 'if') return read(s[1]) && s.slice(2).every(stmt)
    if (s[0] === 'for') {
      const [, head, inner] = s, list = isArr(head) && head[0] === 'of' && isArr(head[1]) && head[1].length === 2 && typeof head[1][1] === 'string' ? objectCall(head[2], m => LISTS.has(m)) : null
      if (list?.length !== 1 || list[0] !== param) return false
      keys.add(head[1][1])
      return stmt(inner)
    }
    if (s[0] === 'let' || s[0] === 'const') return s.slice(1).every(d => {
      const args = isArr(d) && d[0] === '=' && typeof d[1] === 'string' ? objectCall(d[2], m => m === 'getOwnPropertyDescriptor') : null
      if (args === null || !ofKey(args)) return false
      held.add(d[1])
      return true
    })
    if (s[0] === '=') return isArr(s[1]) && s[1][0] === '.' && held.has(s[1][1]) && ATTRIBUTES.has(s[1][2]) && read(s[2])
    const args = objectCall(s, m => m === 'defineProperty')
    return args?.length === 3 && ofKey(args) && given(args[2])
  }
  return stmt(body) && held.size > 0
}

/** The module without its functions that only set attributes, their calls the evaluation of what they are given. */
export function dropAttributes(ast) {
  const list = moduleStmts(ast)
  if (!list) return ast
  const fns = new Map()
  for (const s of list) {
    if (!isArr(s)) continue
    if (s[0] === 'function' && setsAttributes(s[2], s[3])) fns.set(s[1], s)
    const d = s[0] === 'const' && s.length === 2 && isArr(s[1]) && s[1][0] === '=' ? s[1] : null, f = d && typeof d[1] === 'string' && isArr(d[2]) ? d[2] : null
    if (f?.[0] === '=>' && setsAttributes(isArr(f[1]) && f[1][0] === '()' ? f[1][1] : f[1], f[2])) fns.set(d[1], s)
  }
  if (!fns.size) return ast
  // every mention a call of one argument, in place of which the argument is evaluated
  const isCall = (n) => isArr(n) && n[0] === '()' && n.length === 3 && fns.has(n[1]) && argsOf(n[2]).length === 1 && !(isArr(n[2]) && n[2][0] === '...')
  const mentions = (n) => {
    if (typeof n === 'string') return fns.delete(n)
    if (!isArr(n) || n[0] == null || n[0] === 'str') return
    for (let i = isCall(n) ? 2 : 1; i < n.length; i++) mentions(n[i])
  }
  for (const s of list) if (![...fns.values()].includes(s)) mentions(s)
  if (!fns.size) return ast
  const rewrite = (n) => {
    if (!isArr(n) || n[0] == null || n[0] === 'str') return n
    if (isCall(n)) { const of = rewrite(n[2]); return withLoc(['void', isArr(of) && of[0] === '.' && of[2] === 'prototype' ? of[1] : of], n) }
    let out = n
    for (let i = 1; i < n.length; i++) { const c = rewrite(n[i]); if (c !== n[i]) { if (out === n) out = withLoc(n.slice(), n); out[i] = c } }
    return out
  }
  return withLoc([';', ...list.filter(s => ![...fns.values()].includes(s)).map(rewrite)], ast)
}
