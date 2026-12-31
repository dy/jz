/**
 * BindingId renaming and call purity predicates: `mintLocal` (the
 * function-local rename minter), `reassignedNames`, `bindingWritten`, `moduleFunctions`.
 *
 * @module prepare/ident-purity
 */

import { MUTATE_OPS, T, collectParamNames, extractParams } from '../ast.js'
import { arrowWrites, ownerStack, prepState, renameSerial } from './state.js'


/** BindingId totality: every function-local binding renames to the
 *  module-wide-unique `name<T>f<fnId>_<serial>` — fnId = the owning arrow's
 *  ownerStack id, serial = a per-arrow traversal counter (names stay stable
 *  under sibling-function edits). Bare names survive only at module scope
 *  (exports/diagnostics/constInts keep their spelling). Not flagged: the
 *  census collapse (1b) makes unique names load-bearing for correctness. */
export const mintLocal = (name) => `${name}${T}f${ownerStack[ownerStack.length - 1]}_${renameSerial[renameSerial.length - 1]++}`

// The bare names a write node stores into, added to `out` unless `bound`
// holds them: its target through any grouping, and every name a destructuring
// assignment's pattern binds.
const addWriteTargets = (n, out, bound) => {
  let t = n[1]
  while (Array.isArray(t) && t[0] === '()' && t.length === 2) t = t[1]
  if (typeof t === 'string' || isPattern(t)) addPatternNames(t, out, bound)
  else if (Array.isArray(t) && t[0] === '.' && (t[2] === 'call' || t[2] === 'apply')) out.add('.' + t[2])
}
// `['[]', items]` is a pattern; `['[]', obj, index]` is an element, which
// names no binding.
const isPattern = (p) => Array.isArray(p) && p.length <= 2 && (p[0] === '[]' || p[0] === '{}')
const addPatternNames = (p, out, bound) => {
  if (typeof p === 'string') {
    for (let scope = bound; scope; scope = scope.parent) if (scope.names.has(p)) return
    out.add(p)
  }
  else if (!Array.isArray(p)) return
  else if (p[0] === '...' || p[0] === '=') addPatternNames(p[1], out, bound)
  else if (p[0] === ':') addPatternNames(p[2], out, bound)
  else if (isPattern(p) || p[0] === ',' || p[0] === ';') for (let i = 1; i < p.length; i++) addPatternNames(p[i], out, bound)
}

const DECLS = new Set(['let', 'const', 'var']), SCOPES = new Set([';', '{}', 'for', 'for await', 'catch'])

/** The names a module or a function writes, itself or in its inner functions; `.call` and `.apply`
 *  where it stores a member of the name (a function's own one: prepare/handlers.js foldFnCallApply).
 *  An inner function can have its own variable with the same name, and writing to that one doesn't count. */
export const reassignedNames = (root) => {
  const out = new Set()
  const walk = (n, bound) => {
    if (!Array.isArray(n)) return
    if (n[0] === '=>') {
      // A lexical frame owns only its declarations. Copying every ancestor's
      // names into both parameter and body sets makes nested scopes quadratic.
      const inner = { names: collectParamNames(extractParams(n[1])), parent: bound }
      walk(n[1], inner)
      walk(n[2], inner)
      return
    }
    // `let x = 1` declares `x`, it doesn't reassign it.
    if (DECLS.has(n[0])) {
      for (const d of n.slice(1)) walk(Array.isArray(d) && d[0] === '=' ? d[2] : d, bound)
      return
    }
    if (MUTATE_OPS.has(n[0])) addWriteTargets(n, out, bound)
    const head = n[0] === 'for' || n[0] === 'for await' ? n[1] : null
    if (head && (head[0] === 'of' || head[0] === 'in')) addWriteTargets(head, out, bound)
    // Outside of inner functions, the declared names are the ones we are looking for.
    if (bound && SCOPES.has(n[0])) {
      const names = collectParamNames(n[0] === 'catch' ? [n[1]] : [])
      for (const c of head ?? n) if (Array.isArray(c) && DECLS.has(c[0])) collectParamNames(c.slice(1), names)
      bound = { names, parent: bound }
    }
    for (let i = 1; i < n.length; i++) walk(n[i], bound)
  }
  walk(root, null)
  return out
}

/** Something writes the binding `name` being declared here: the module's
 *  census at the top level, the enclosing arrow's inside a function. */
export function bindingWritten(name) {
  if (prepState.depth === 0) return !!prepState.reassignedTopLevel?.has(name)
  const top = arrowWrites[arrowWrites.length - 1]
  return (top.names ||= reassignedNames([';', top.params, top.body])).has(name)
}

/** The names a module's level binds to a function literal and nothing writes (`written`): each holds that function
 *  wherever the module reads it, the function's own body and what stands ahead of the declaration included. */
export const moduleFunctions = (node, written, out = new Set()) => {
  if (!Array.isArray(node)) return out
  if (node[0] === ';' || node[0] === 'export') for (let i = 1; i < node.length; i++) moduleFunctions(node[i], written, out)
  else if (node[0] === 'let' || node[0] === 'const') for (let i = 1; i < node.length; i++) {
    const d = node[i]
    if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && Array.isArray(d[2]) && d[2][0] === '=>' && !written.has(d[1])) out.add(d[1])
  }
  return out
}
