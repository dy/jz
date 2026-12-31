/**
 * What the program's constants hold, known before anything that reads them is prepared: `bindConstants`, and what an
 * expression of the source is by them; and the literal lists read where they are written, constants of the module
 * (`hoistIndexedConstLiterals`).
 *
 * @module prepare/literals
 */

import { staticPropertyKey, staticValue } from '../static.js'
import { isAccessorSlot, literalProps, nodeKey, ungroup, walkAst } from '../ast.js'
import { includeForStringValue } from '../autoload.js'
import { ctx } from '../ctx.js'
import { arrayLiteralItems } from './destructure.js'
import { bindingWritten } from './ident-purity.js'
import { moduleBinds, named } from './scope.js'
import { prepState, scopes } from './state.js'
import { LIST_READS } from './steady.js'

/** The text an expression of the source is wherever it runs, or null. */
export const staticStringExpr = (node) => { const value = staticValue(node, named); return typeof value === 'string' ? value : null }
/** The property key it names there, or null. */
export const keyOf = (node) => staticPropertyKey(node, named)
/** The key a property is written under (`a`, `'a'`, `1`, `[e]`), null where only the run knows it. */
export const knownKey = (key) => typeof key === 'string' ? key
  : keyOf(Array.isArray(key) && key[0] === '[]' && key.length === 2 ? key[1] : key)

export function staticString(value) {
  includeForStringValue()
  return ['str', value]
}

/** The constants a list of statements declares, ahead of the first of them: a function stands above what it reads. A
 *  `let` is one where nothing writes it. */
export const bindConstants = (stmts) => {
  for (const stmt of stmts) {
    const decl = Array.isArray(stmt) && stmt[0] === 'export' ? stmt[1] : stmt
    if (Array.isArray(decl) && (decl[0] === 'const' || decl[0] === 'let'))
      for (let i = 1; i < decl.length; i++) if (Array.isArray(decl[i]) && decl[i][0] === '=' && typeof decl[i][1] === 'string') bindConstant(decl[0], decl[i][1], decl[i][2])
  }
}

const bindConstant = (op, name, init) => {
  // (a name the lowering has just made is in no scope yet, and has no fact)
  if (!(scopes.length ? scopes[scopes.length - 1].has(name) : moduleBinds(name))) return
  const text = staticStringExpr(init)
  if (text !== null) { if (op === 'const' || !bindingWritten(name)) (ctx.scope.constStrs ??= new Map()).set(named(name), text); return }
  if (!prepState.steady?.has(name)) return
  const value = unfrozen(ungroup(init)), texts = arrayLiteralItems(value)?.map(staticStringExpr)
  if (texts?.length) { if (!texts.includes(null)) (ctx.scope.constLists ??= new Map()).set(named(name), texts); return }
  const fields = Array.isArray(value) && value[0] === '{}' ? scalarFields(value) : null
  if (fields !== null) (ctx.scope.constFields ??= new Map()).set(named(name), fields)
}

// What `Object.freeze` is given: it hands that back.
const unfrozen = (node) => Array.isArray(node) && node[0] === '()' && node.length === 3 && Array.isArray(node[1]) &&
  node[1][0] === '.' && node[1][1] === 'Object' && node[1][2] === 'freeze' && named('Object') === null ? ungroup(node[2]) : node

// The fields of a table that hold a scalar, or null where not every key is known, or where a call the table's name takes
// for a reading one (steady.js) may run the program's code.
const scalarFields = (table) => {
  const fields = new Map()
  for (const p of literalProps(table)) {
    if (p == null) continue
    const key = typeof p === 'string' ? p : p[0] === ':' ? knownKey(p[1]) : null
    if (key === null || key === '__proto__' || isAccessorSlot(key)) return null
    const value = staticValue(typeof p === 'string' ? p : p[2], named)
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') fields.set(key, value)
    else if (LIST_READS.has(key)) return null
    else fields.delete(key)
  }
  return fields
}

// Operators that end in `=` without assigning.
const EQ_LIKE_OPS = new Set(['==', '===', '!=', '!==', '<=', '>='])


/** `[c0,c1,…][i]` inside a function body allocates the literal PER EVALUATION —
 *  the '[' static-data lowering is module-scope-gated because a NAMED local
 *  literal could leak per-instance mutations across calls. A literal in the
 *  RECEIVER position of its own read can neither escape nor be written, so
 *  hoist it to a synthetic module-level const: one shared data segment + the
 *  staticArrs base/len fold, with duplicates interned by content (beat-style
 *  samplers read several such tables per sample — 3×144 B allocs/sample in the
 *  Sierpinski floatbeat; a const index rides the same path and folds all the
 *  way to a constant). Elements: number literals (incl. unary minus) only —
 *  exactly the static-extractable set the '[' lowering takes. */
export function hoistIndexedConstLiterals(root) {
  const lits = new Map()   // content key → synthetic const name
  const decls = []
  // Parse shapes: number literal = [null, n]; unary minus = ['-', lit];
  // array literal = ['[]', elems] (unary '[]'), elems = [',', ...] | one lit | undefined;
  // subscript = ['[]', receiver, index] (binary '[]').
  const numLitVal = (e) => Array.isArray(e) && e.length === 2 && e[0] == null && typeof e[1] === 'number' ? e[1]
    : Array.isArray(e) && e[0] === '-' && e.length === 2 ? (v => v === null ? null : -v)(numLitVal(e[1]))
    : null
  // A literal read in WRITE position (`[1,2][0] = 5`, `[1,2][k]++`, `delete [1,2][0]`,
  // destructuring targets) must keep its fresh per-evaluation array — rewriting it
  // would mutate the shared segment under every other read interned to the same
  // content. Post-order rewrites children before the parent assign is visible, so
  // collect banned '[]' nodes in a first pass over every assignment-target subtree.
  const banned = new Set()
  const banIn = (t) => walkAst(t, { enter: (n) => { if (n[0] === '[]') banned.add(n) } })
  walkAst(root, { enter: (node) => {
    const op = node[0]
    if (typeof op === 'string' && (op === '++' || op === '--' || op === 'delete' || op === '=' ||
        (op.length >= 2 && op.endsWith('=') && !EQ_LIKE_OPS.has(op))))
      banIn(node[1])
  } })
  walkAst(root, { exit: node => {
    if (node[0] !== '[]' || node.length !== 3 || banned.has(node)) return
    const lit = node[1]
    if (!Array.isArray(lit) || lit[0] !== '[]' || lit.length !== 2) return
    const inner = lit[1]
    const elems = Array.isArray(inner) && inner[0] === ',' ? inner.slice(1) : inner === undefined ? [] : [inner]
    if (!elems.length) return
    const vals = elems.map(numLitVal)
    if (vals.some(v => v === null)) return
    const key = nodeKey(vals)
    let name = lits.get(key)
    if (name == null) {
      name = `__salit${lits.size}`
      lits.set(key, name)
      decls.push(['const', ['=', name, lit]])
      // the literal's length, for the reads emitted before the const is (module
      // init follows the functions): an index within it needs no bounds test
      ;(ctx.scope.staticLitLens ||= new Map()).set(name, vals.length)
    }
    node[1] = name
  } })
  if (!decls.length) return root
  if (Array.isArray(root) && root[0] === ';') { root.splice(1, 0, ...decls); return root }
  return [';', ...decls, root]
}
