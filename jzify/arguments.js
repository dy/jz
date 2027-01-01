/**
 * `arguments` object + destructuring-param lowering for function→arrow conversion.
 * Keep parameter effects outside the state machine.
 *
 * @module jzify/arguments
 */

import { collectParamNames, extractParams, overKey, paramsAt, withLoc, MUTATE_OPS } from '../src/ast.js'
import { hasArrayPattern } from '../src/iterator-pattern.js'
import { isDestructurePat } from './hoist-vars.js'

export function usesArguments(node) {
  if (node === 'arguments') return true
  // Literal node `[, value]` (op === null) — node[1] is a string/number VALUE, not an
  // identifier. A string literal `'arguments'` must not read as the arguments object.
  if (!Array.isArray(node) || node[0] == null) return false
  // A function but an arrow has an `arguments` of its own; its computed key (an accessor's, a member's) reads the one around it.
  if (paramsAt(node[0]) === 2) return Array.isArray(node[1]) && usesArguments(node[1])
  if (node[0] === '.' || node[0] === '?.') return usesArguments(node[1])
  if (node[0] === ':') return Array.isArray(node[1]) && usesArguments(node[1]) || usesArguments(node[2])
  for (let i = 1; i < node.length; i++) if (usesArguments(node[i])) return true
  return false
}

// A parameter literally named `arguments` (or a destructure / default / rest that
// binds it) SHADOWS the arguments object: every `arguments` in the body resolves to
// that parameter, not the args array. So the args-object lowering must not fire —
// `function f(arguments){ return arguments }` is just a one-param function, and `f()`
// returns undefined (not the `[]` args object). Mirrors the spec's param-scope
// shadowing of the implicit `arguments` binding (test262 13_A15_T3).
function paramsBindArguments(params) {
  const bound = (p) => {
    if (p === 'arguments') return true
    if (!Array.isArray(p)) return false
    if (p[0] === '=' || p[0] === '...') return bound(p[1])
    if (p[0] === '[]' || p[0] === '{}' || p[0] === ',') return p.slice(1).some(bound)
    if (p[0] === ':') return bound(p[2])
    return false
  }
  return extractParams(params).some(bound)
}

function bindsArguments(body) {
  const isArgDecl = s => Array.isArray(s) && (s[0] === 'var' || s[0] === 'let' || s[0] === 'const') &&
    s.slice(1).some(d => d === 'arguments' || (Array.isArray(d) && d[0] === '=' && d[1] === 'arguments'))
  let n = body
  if (Array.isArray(n) && n[0] === '{}') n = n[1]
  if (Array.isArray(n) && n[0] === ';') return n.slice(1).some(isArgDecl)
  return isArgDecl(n)
}

// A body-level `var arguments = X` (NOT a parameter — that's paramsBindArguments,
// handled by the caller before this ever runs) does not create an independent
// binding. Per FunctionDeclarationInstantiation, `arguments` is already var-bound
// to the real Arguments object before the body's own `var` hoisting runs, so
// hoisting a `var arguments` is a no-op there — only the ASSIGNMENT half of `var
// arguments = X` has any effect, at its ORIGINAL position, exactly like any other
// reassignment of an already-bound name (test262 language/statements/function/
// S13_A15_T4.js: `return typeof arguments; var arguments = X;` — the assignment
// is unreached dead code after the return, so `typeof arguments` must still see
// the real Arguments object, not `X` or `undefined`). Strip the `var`-ness of
// just the `arguments` declarator(s) IN PLACE — `var arguments = X` becomes the
// plain assignment `arguments = X`; a bare `var arguments` (no initializer) is a
// pure no-op, dropped — so every `arguments` reference in the body, including
// this one, keeps resolving to the SAME binding, and the real-arguments-object
// materialization below (triggered because `usesArguments` now sees this
// reference too) renames it right along with every other read.
// This runs AFTER hoistVars (jzify/index.js hoists before transformScope), which
// already split a source-level `var arguments = X` into a bare hoisted decl at
// the function top — `let arguments` (hoistVars promotes to `let`, not `var` —
// same effective top-of-function-undefined start) — plus a plain `arguments = X`
// assignment left at the original site. So the decl half arrives here bare
// (never with an initializer) and must be matched on 'var'/'let'/'const' alike
// (isArgDecl, just above, already does); leaving 'var' unmatched let a hoisted
// `let arguments` (later renamed to e.g. `let arg0`) survive as a real
// mid-block redeclaration that shadowed the rest-param binding of the same
// name with a fresh always-undefined local — silently reproducing the exact
// bug this function exists to fix.
function stripArgumentsVarDecl(body) {
  const convertList = (stmts) => stmts.flatMap(s => {
    if (!Array.isArray(s) || (s[0] !== 'var' && s[0] !== 'let' && s[0] !== 'const')) return [s]
    const kept = []
    const out = []
    for (const d of s.slice(1)) {
      if (d === 'arguments') continue // bare `var arguments;` — no-op, drop
      if (Array.isArray(d) && d[0] === '=' && d[1] === 'arguments') { out.push(['=', 'arguments', d[2]]); continue }
      kept.push(d)
    }
    if (kept.length) out.unshift([s[0], ...kept])
    return out
  })
  let n = body
  if (Array.isArray(n) && n[0] === '{}') {
    const inner = n[1]
    const stmts = Array.isArray(inner) && inner[0] === ';' ? inner.slice(1) : inner == null ? [] : [inner]
    const converted = convertList(stmts)
    return ['{}', converted.length === 1 ? converted[0] : [';', ...converted]]
  }
  if (Array.isArray(n) && n[0] === ';') {
    const converted = convertList(n.slice(1))
    return converted.length === 1 ? converted[0] : [';', ...converted]
  }
  const converted = convertList([n])
  return converted.length === 1 ? converted[0] : [';', ...converted]
}

// What a node rewrites to stands at its source position (ast.js withLoc).
function renameArguments(node, to) { return withLoc(renameArgumentsNode(node, to), node) }
function renameArgumentsNode(node, to) {
  if (node === 'arguments') return to
  // Literal node `[, value]` — node[1] is a value, not an identifier; leave untouched
  // so a string literal `'arguments'` survives the rename.
  if (!Array.isArray(node) || node[0] == null) return node
  if (paramsAt(node[0]) === 2) return overKey(node, (key) => renameArguments(key, to))
  if (node[0] === '.' || node[0] === '?.')
    return [node[0], renameArguments(node[1], to), node[2]]
  if (node[0] === ':')
    return [node[0], Array.isArray(node[1]) ? renameArguments(node[1], to) : node[1], renameArguments(node[2], to)]
  // (a shorthand member is its key and a reference: `{ arguments }`)
  const member = (m) => m === 'arguments' ? [':', m, to] : renameArguments(m, to)
  if (node[0] === '{}') return ['{}', ...node.slice(1).map(m => Array.isArray(m) && m[0] === ',' ? withLoc([',', ...m.slice(1).map(member)], m) : member(m))]
  return node.map(n => renameArguments(n, to))
}

// The arguments object keeps its length: a store at or past it defines a
// property beside the elements (jz's array grows instead), and `length` is a
// property of its own. A function that writes either reads its length from a
// binding of its own, and iterates `for…of arguments` by that length, live as
// the array iterator is. Other whole-object uses see the array.
const writesArguments = (node, name) => Array.isArray(node) && node[0] != null && (
  MUTATE_OPS.has(node[0]) && Array.isArray(node[1]) && node[1][1] === name && (node[1][0] === '[]' || node[1][0] === '.' && node[1][2] === 'length') ||
  node.some((c, i) => i > 0 && writesArguments(c, name)))
function argumentsLength(node, name, len, temp) {
  if (!Array.isArray(node) || node[0] == null) return node
  if (node[0] === '.' && node[1] === name && node[2] === 'length') return withLoc(len, node)
  if (node[0] === 'for' && Array.isArray(node[1]) && node[1][0] === 'of' && node[1][2] === name) {
    const i = temp('ai'), head = node[1][1], at = ['[]', name, i]
    const bind = Array.isArray(head) && (head[0] === 'var' || head[0] === 'let' || head[0] === 'const')
      ? [head[0], ['=', head[1], at]] : ['=', head, at]
    return withLoc(['for', [';', ['let', ['=', i, [null, 0]]], ['<', i, len], ['++', i]],
      ['{}', [';', bind, argumentsLength(node[2], name, len, temp)]]], node)
  }
  let out = node
  for (let k = 1; k < node.length; k++) {
    const c = argumentsLength(node[k], name, len, temp)
    if (c !== node[k]) { if (out === node) out = node.slice(); out[k] = c }
  }
  return out === node ? node : withLoc(out, node)
}

function prependParamDecls(decl, body) { return withLoc(prependParamDeclsTo(decl, body), body) }
function prependParamDeclsTo(decl, body) {
  if (Array.isArray(body) && body[0] === '{}') {
    const inner = body[1]
    if (Array.isArray(inner) && inner[0] === ';') return ['{}', [';', decl, ...inner.slice(1)]]
    if (inner == null) return ['{}', decl]
    return ['{}', [';', decl, inner]]
  }
  if (Array.isArray(body) && (body[0] === ';' || body[0] === 'return')) return [';', decl, body]
  return ['{}', [';', decl, ['return', body]]]
}

// A parameter list with a pattern keeps its arguments positional: the pattern's
// place takes the argument whole, and the patterns and the defaults after the
// first of them initialize in order inside the body (or in a generator's
// factory), without a rest array. A name before that is the parameter itself; a
// pattern's own default leaves its place one (a function's `length` ends there).
const patterned = (p) => isDestructurePat(p) || hasArrayPattern(p) || p?.[0] === '...' && patterned(p[1])
function lowerPatterns(params, temp) {
  const raw = extractParams(params)
  if (!raw.some(patterned)) return [params, []]
  const inits = [], args = []
  for (const p of raw) {
    const rest = p?.[0] === '...', def = Array.isArray(p) && p[0] === '='
    if (typeof p === 'string' || !patterned(p) && (rest || !inits.length)) { args.push(p); continue }
    const arg = temp('pa')
    args.push(rest ? ['...', arg] : def ? ['=', arg, [null, undefined]] : arg)
    // each binding stands where the parameter was written
    inits.push(withLoc(['=', rest || def ? p[1] : p, def ? ['?:', ['===', arg, [null, undefined]], p[2], arg] : arg], p))
  }
  const list = ['()', args.length > 1 ? [',', ...args] : args[0]]
  // (an array pattern reads the protocol's steps as statements: its names are declared ahead)
  return [list, raw.some(hasArrayPattern) ? [['let', ...collectParamNames(inits.map(d => d[1]))], ...inits] : [withLoc(['let', ...inits], inits[0])]]
}

/** @param {ReturnType<import('./names.js').createNames>} names */
export function createArgumentsLowering(names) {
  // Generators consume the initializer list in their factory, outside the
  // suspended body. Ordinary functions prepend the same list to their body.
  function lowerArguments(params, body, split = false) {
    const finish = (p, b, init) => split ? [p, b, init]
      : [p, init.length ? prependParamDecls(init.length === 1 ? init[0] : [';', ...init], b) : b]
    // Sloppy simple parameter lists may repeat a name. ECMAScript binds the
    // LAST slot; earlier slots are still ABI positions but are unreachable by
    // name. Rename only those earlier duplicates to fresh ignored bindings so
    // WAT never receives duplicate `$param` declarations at O0.
    const simple = extractParams(params)
    if (simple.length > 1 && simple.every(p => typeof p === 'string')) {
      const seen = new Set(), next = simple.slice()
      let changed = false
      for (let i = next.length - 1; i >= 0; i--) {
        if (seen.has(next[i])) { next[i] = names.arg(); changed = true }
        else seen.add(next[i])
      }
      if (changed) {
        const payload = next.length > 1 ? [',', ...next] : next[0]
        params = Array.isArray(params) && params[0] === '()' ? ['()', payload]
          : Array.isArray(params) && params[0] === ',' ? payload : next[0]
      }
    }
    // A param named `arguments` shadows the implicit args object: rename it (and its
    // in-scope body refs — renameArguments stops at nested `function`s, and arrows
    // legitimately inherit the param) to a fresh binding, so it becomes an ordinary
    // parameter. No args-object lowering fires, and the strict-subset
    // `arguments`-unsupported guard never sees the name. (test262 13_A15_T3.)
    if (paramsBindArguments(params)) {
      const fresh = names.arg()
      return lowerArguments(renameArguments(params, fresh), renameArguments(body, fresh), split)
    }
    if (bindsArguments(body)) body = stripArgumentsVarDecl(body)
    const lowered = lowerPatterns(params, names.genTemp), init = lowered[1]
    params = lowered[0]
    const usesArgsObj = usesArguments(params) || usesArguments(body) || init.some(usesArguments)
    if (!usesArgsObj) return finish(params, body, init)
    const name = names.arg()
    const decls = []
    // each parameter's binding stands where the parameter was written
    const bind = (target, value, param) => decls.push(withLoc(withLoc(['=', target, value], target), param))
    for (const [idx, param] of extractParams(params).entries()) {
      if (Array.isArray(param) && param[0] === '...') {
        bind(param[1], ['()', ['.', name, 'slice'], [null, idx]], param)
        continue
      }
      if (Array.isArray(param) && param[0] === '=') {
        // Param default fires ONLY on undefined, not null — `??` would take the
        // default for a passed null. The rest-array index read is idempotent
        // and pure, so the ternary re-reads instead of spilling a temp.
        const read = () => ['[]', name, [null, idx]]
        bind(param[1], ['?:', ['===', read(), 'undefined'], renameArguments(param[2], name), read()], param)
        continue
      }
      bind(param, ['[]', name, [null, idx]], param)
    }
    let renamed = renameArguments(body, name)
    if (writesArguments(renamed, name)) {
      const len = names.genTemp('alen')
      renamed = prependParamDecls(['let', ['=', len, ['.', name, 'length']]], argumentsLength(renamed, name, len, names.genTemp))
    }
    const initializers = decls.length ? [withLoc(['let', ...decls], decls[0])] : []
    for (const st of init) initializers.push(renameArguments(st, name))
    return finish(['()', ['...', name]], renamed, initializers)
  }

  let transformRef = null
  const transformPattern = (node) => {
    const transform = transformRef
    if (node == null || !Array.isArray(node)) return node
    const op = node[0]
    if (op === '=') return withLoc(['=', transformPattern(node[1]), transform(node[2])], node)
    if (op === ':') return withLoc([':', transform(node[1]), transformPattern(node[2])], node)
    if (op === '...') return withLoc(['...', transformPattern(node[1])], node)
    if (op === '[]' || op === '{}' || op === ',') return withLoc([op, ...node.slice(1).map(transformPattern)], node)
    return transform(node)
  }

  return {
    lowerArguments,
    transformPattern,
    bindTransform(fn) { transformRef = fn },
  }
}
