/**
 * The lists and tables of a program that are for good what they were written as.
 *
 * `new RegExp(WORDS.join('|'))` is compiled with the program, and `{ [Kind.A]: 1 }` is a record, only while the list and the
 * table hold what their declarations gave them. That is proven by the reads: every mention of the name is one this file
 * knows to leave the value as it is and to hand it to nobody. A list of the ways to write would never be whole: a method in
 * brackets, an alias, a callback's third argument, a pattern's target.
 *
 * Asked of a program's modules all at once, as parsed, and by spelling: two variables of one name are held to the mentions
 * of both, an export to those of every module.
 *
 * @module prepare/steady
 */
import { MUTATE_OPS, collectParamNames, ungroup } from '../ast.js'

/** A list's methods that leave it as it is and call nothing they are given. */
export const LIST_READS = new Set(['at', 'concat', 'entries', 'includes', 'indexOf', 'join', 'keys', 'lastIndexOf', 'slice', 'toString', 'values'])
const TABLE_READS = new Set(['entries', 'freeze', 'keys', 'values']), DECLS = new Set(['const', 'let', 'var'])

const isArr = (n) => Array.isArray(n)
const isMember = (n) => n[0] === '.' || n[0] === '?.' || (n[0] === '[]' || n[0] === '?.[]') && n.length === 3
const isPattern = (n) => isArr(n) && (n[0] === '{}' || n[0] === '[]' && n.length === 2)
const isImport = (s) => s[0] === 'import' || s[0] === ',' && isArr(s[1]) && s[1][0] === 'import'
// (`export { a, b as c }`, `export * from`; the others declare what they export)
const isList = (s) => s[0] === 'export' && isArr(s[1]) && (s[1][0] === '{}' || s[1][0] === 'from')
const writes = (op) => MUTATE_OPS.has(op) || op === 'delete' || op === 'of' || op === 'in'

// Whether a mention, at `i` in `up`, that at `j` in `over`, leaves the value as it is: its declaration, a member read or a
// reading method called, a walk over it.
const leaves = (up, i, over, j) => {
  if (up[0] === '...' || i === 2 && (up[0] === 'of' || up[0] === 'in') || DECLS.has(up[0]) || i === 1 && up[0] === '=' && over !== null && DECLS.has(over[0])) return true
  if (i !== 1 || !isMember(up)) return false
  if (over === null || j !== 1) return true
  if (over[0] === '()' || over[0] === '?.()') return (up[0] === '.' || up[0] === '?.') && LIST_READS.has(up[2])
  return !writes(over[0]) && over[0] !== '``'
}

// `Object.keys(X)`, where nothing of the program's is called so.
const listsTable = (n) => n[0] === '()' && isArr(n[1]) && n[1][0] === '.' && n[1][1] === 'Object' && TABLE_READS.has(n[1][2])

/** The names each module declares with a value that no mention of them in any module may change, or hand to what may: a
 *  module's tree, as parsed, to its names. */
export const steadyNames = (asts) => {
  const changed = new Set(), exported = new Set(), listed = [], held = []
  let own = null, spaces = null, open = false   // `spaces`: the module's names of namespaces; `open`: one went by its value, and what modules export with it
  // An import's or an export's names (`given`: an export's). One that goes by another name is lost sight of.
  const names = (s, given) => {
    if (typeof s === 'string') { if (given) { exported.add(s); if (spaces.has(s)) open = true } if (s === 'Object') changed.add(s) }
    else if (isArr(s) && s[0] === 'as') { if (s[1] !== '*') { changed.add(s[1]); names(s[1], given) } else if (given) open = true; else spaces.add(s[2]) }
    else if (isArr(s) && s[0] != null) for (let i = 1; i < s.length; i++) names(s[i], given)
  }
  const walk = (n, up, i, over, j, target) => {
    n = ungroup(n)
    // (`ns.x` of a namespace is the export's name)
    const name = typeof n === 'string' ? n : isArr(n) && (n[0] === '.' || n[0] === '?.') && spaces.has(n[1]) ? n[2] : null
    if (name !== null) {
      if (name === n && (spaces.has(n) || n === 'import' && up[0] === '()')) open = true
      else if (name === 'Object') { if (i !== 1 || !isMember(up) || over !== null && j === 1 && writes(over[0])) changed.add(name) }
      else if (!target && i === 2 && listsTable(up)) listed.push(name)
      else if (target || !leaves(up, i, over, j)) changed.add(name)
      else if (i === 1 && up[0] === '=') own.add(name)
      return
    }
    if (!isArr(n) || n[0] == null || n[0] === '//' || isImport(n) || isList(n)) return
    for (let k = n[0] === ':' && typeof n[1] === 'string' ? 2 : 1, end = n[0] === '.' || n[0] === '?.' ? 2 : n.length; k < end; k++)
      walk(n[k], n, k, up, i, target || k === 1 && writes(n[0]) && isPattern(ungroup(n[1])))
  }
  for (const ast of asts) {
    const stmts = isArr(ast) && ast[0] === ';' ? ast.slice(1) : [ast]
    own = new Set(); spaces = new Set(); held.push(own)
    // (an import stands ahead of what reads it, wherever it is written)
    for (const s of stmts) if (isArr(s) && isImport(s)) names(s, false)
    for (const s of stmts) if (isArr(s) && s[0] === 'export') if (isList(s)) names(s[1], true); else if (isArr(s[1]) && DECLS.has(s[1][0])) collectParamNames(s[1], exported, 1)
    walk(ast, [';'], 0, null, 0, false)
  }
  if (changed.has('Object')) for (const name of listed) changed.add(name)
  if (open) for (const name of exported) changed.add(name)
  return new Map(asts.map((ast, i) => [ast, new Set([...held[i]].filter((name) => !changed.has(name)))]))
}
