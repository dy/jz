/**
 * A class's private names, each a spelling of its own in the program.
 *
 * The language makes a private name anew for each class that declares it (ECMA-262 15.7.14): the `#x` of a class, of the
 * class deriving it and of one written inside it are three names, and no string is any of them. A layout's member is told
 * by its text, so each declared name takes one no program can write: `#x` and the class namespace's mark (ast.js
 * CLASS_T), a number behind it from the second class that declares the name. Every module of the program is parsed by the
 * step that runs this (src/parse.js), jz's own among them: a program's class may derive `EventTarget`, whose `#listeners`
 * stands in std/events.js. A message shows the name as written (ctx.js shown).
 *
 * It follows the reader, which holds every use to a declaration in scope (grammar.js).
 *
 * @module private-names
 */
import { CLASS_T, stmtList } from './ast.js'

// a name as written: how many classes of the compile declare it
const declared = new Map()
export const restartPrivateNames = () => { declared.clear() }
const spelled = (name) => {
  const n = (declared.get(name) ?? 0) + 1
  declared.set(name, n)
  return name + CLASS_T + (n > 1 ? n : '')
}

const isWritten = (name) => typeof name === 'string' && name[0] === '#'
// the name a class's element declares: `#x`, `#x = 1`, `#x() {}`, `get #x() {}`, each after `static` too
const NAMING = new Set(['static', '=', ':', 'get', 'set'])
const nameOf = (m) => Array.isArray(m) && NAMING.has(m[0]) ? nameOf(m[1]) : m

/** The tree `n` with its private names spelled, in place; `scope`: those of the classes around it. */
export const spellPrivateNames = (n, scope = null) => {
  if (!Array.isArray(n) || n[0] == null || n[0] === '//') return
  let inner = scope
  if (n[0] === 'class') {
    spellPrivateNames(n[2], scope)   // (what a class extends is read outside it)
    const own = new Map()
    for (const m of stmtList(n[3])) { const name = nameOf(m); if (isWritten(name) && !own.has(name)) own.set(name, spelled(name)) }
    if (own.size) { inner = new Map(scope); for (const [name, text] of own) inner.set(name, text) }
  }
  for (let i = n[0] === 'class' ? 3 : 1; i < n.length; i++) {
    if (isWritten(n[i])) n[i] = inner?.get(n[i]) ?? n[i]
    else spellPrivateNames(n[i], inner)
  }
}
