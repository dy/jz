/**
 * Scope-chain machinery: resolveScope/isDeclared/prescanBlockDecls/pushScope/popScope,
 * plus binding-name collection and identifier substitution used while expanding
 * destructuring and rewriting loop bodies.
 *
 * @module prepare/scope
 */

import { REFS_THROUGH_ARROWS, T, refsName } from '../ast.js'
import { ctx, declGlobal, err } from '../ctx.js'
import { mintLocal } from './ident-purity.js'
import { prepState, scopes } from './state.js'



/** Resolve variable name through block scope chain (innermost rename wins). */
export function resolveScope(name) {
  for (let i = scopes.length - 1; i >= 0; i--)
    if (scopes[i].has(name)) return scopes[i].get(name)
  return name
}

/** Check if name is declared in any current scope level. */
export function isDeclared(name) {
  return scopes.some(s => s.has(name))
}

/** What `name` is bound to where it is read: in the scopes open there, else in the module's chain
 *  (undefined where neither gives it another spelling). */
export const boundTo = (name) => scopes.length && isDeclared(name) ? resolveScope(name) : ctx.scope.chain[name]

/** Whether the module itself declares `name`, which every function of it sees wherever the declaration stands. */
export const moduleBinds = (name) => {
  const ast = ctx.module.ast
  let names = prepState.moduleNames.get(ast)
  if (!names) prepState.moduleNames.set(ast, names = blockDeclNames(ast))
  return names.has(name)
}

/** What the program calls the binding `name` is where it is read here, ahead of its declaration too; null of a name no
 *  declaration takes, a builtin's or the host's. A fact kept by it is that binding's alone. */
export const named = (name) => {
  const key = boundTo(name), prefix = ctx.module.currentPrefix
  if (key !== undefined && key !== name) return key
  return key === undefined && !moduleBinds(name) ? null : prefix ? `${prefix}$${name}` : name
}

/** `name` reads as `key` from here on, where it is declared: in the block or the function open here,
 *  else in the module, through the chain every import resolves through. */
export const bindTo = (name, key) => { if (scopes.length) scopes[scopes.length - 1].set(name, key); else ctx.scope.chain[name] = key }

/** The names a block declares, in the scope just pushed, before its statements are
 *  read: a closure standing ahead of a declaration captures the block's binding, not
 *  an outer one of the name (`let x = 100; { let f = () => x; let x = 5; f() }` is 5).
 *  The declaration then takes the name given here. (Read ahead of its declaration
 *  outside a closure, such a name is an error in JavaScript.) A constant is one to
 *  what is written above it too: a function the block hoists. */
export function prescanBlockDecls(node) {
  const top = scopes[scopes.length - 1]
  if (!top) return
  for (const name of blockDeclNames(node)) {
    if (typeof name !== 'string' || top.has(name) || name.includes(T)) continue
    // (the module's own blocks hold no name twice: module-code.js)
    top.set(name, prepState.depth !== 0 ? mintLocal(name) : name)
  }
  for (const name of blockDeclNames(node, new Set(), 'const')) if (!name.includes(T)) prepState.localConsts.add(top.get(name))
}

/** The names a block or a module declares for itself, in source order: its immediate
 *  plain `let`/`const` bindings, a module's exported ones among them; of `only` one kind, where given. */
export function blockDeclNames(node, out = new Set(), only = null) {
  if (!Array.isArray(node)) return out
  // a nested bare [';' …] list is the SAME block scope (only {} creates one) —
  // the for-of lowering wraps bodies as [';', bindStmt, origBody]
  if (node[0] === ';') for (let i = 1; i < node.length; i++) blockDeclNames(node[i], out, only)
  else if (node[0] === 'export') blockDeclNames(node[1], out, only)
  else if (only !== null ? node[0] === only : node[0] === 'let' || node[0] === 'const') for (let i = 1; i < node.length; i++) {
    const d = node[i]
    bindingNames(Array.isArray(d) && d[0] === '=' ? d[1] : d, out)
  }
  return out
}

/** Whether `node` names a variable of `names`: a literal's value, a regex's source
 *  and a property's name are none (a key is one only where it is computed). */
export const namesAny = (node, names) => typeof node === 'string' ? names.has(node)
  : Array.isArray(node) && node[0] != null && node[0] !== '//' && node[0] !== 'str' && (
    node[0] === '.' || node[0] === '?.' ? namesAny(node[1], names)
    : node[0] === ':' ? (typeof node[1] !== 'string' && namesAny(node[1], names)) || namesAny(node[2], names)
    : node.some((c, i) => i > 0 && namesAny(c, names)))

export const pushScope = (scope = new Map()) => { scopes.push(scope) }
export const popScope = () => { scopes.pop() }

export function bindingNames(pattern, out = new Set()) {
  if (typeof pattern === 'string') out.add(pattern)
  else if (Array.isArray(pattern)) {
    if (pattern[0] === '...' && typeof pattern[1] === 'string') out.add(pattern[1])
    else if (pattern[0] === '=') bindingNames(pattern[1], out)
    else if (pattern[0] === ':') bindingNames(pattern[2], out)
    else if (pattern[0] === '[]' || pattern[0] === '{}' || pattern[0] === ',') {
      for (const item of pattern.slice(1)) bindingNames(item, out)
    }
  }
  return out
}

/** Does any arrow inside `node` reference `name`, in its body or a parameter
 *  default? The capture test for the per-iteration for-head `let` lowering
 *  (pay only when actually captured). */
export function bodyCapturesName(node, name) {
  if (!Array.isArray(node)) return false
  if (node[0] === '=>') return refsName(node, name, REFS_THROUGH_ARROWS)
  for (let i = 1; i < node.length; i++) if (bodyCapturesName(node[i], name)) return true
  return false
}

/** Rename bare identifiers per `map` — literal nodes and non-computed property
 *  keys stay untouched. Used to point a for-head's cond/step at the carrier. */
export function substIdents(node, map) {
  if (typeof node === 'string') return map.get(node) ?? node
  if (!Array.isArray(node) || node[0] == null) return node
  if (node[0] === 'str') return node
  if (node[0] === '.') return ['.', substIdents(node[1], map), node[2]]
  // Property/label key position is not an identifier read (`{ i: i }` in a
  // for-head cond must rename only the VALUE side).
  if (node[0] === ':' && typeof node[1] === 'string') return [':', node[1], ...node.slice(2).map(n => substIdents(n, map))]
  return [node[0], ...node.slice(1).map(n => substIdents(n, map))]
}

// Element count of a prepared inline array literal `['[', e0, e1, …]` with no
// spread (spread → dynamic length). Returns null when not such a literal, so
// destructuring a non-literal source keeps its runtime element reads.
export const inlineArrayLen = (e) =>
  Array.isArray(e) && e[0] === '[' && !e.slice(1).some(x => Array.isArray(x) && x[0] === '...')
    ? e.length - 1 : null

export function declareGlobal(name, user = true) {
  if (prepState.depth !== 0 || typeof name !== 'string') return name
  if (ctx.scope.globals.has(name)) err(`'${name}' conflicts with a compiler internal — choose a different name`)
  declGlobal(name, 'f64')
  if (user) ctx.scope.userGlobals.add(name)
  return name
}

