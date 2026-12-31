/**
 * Var hoisting — bubble `var` to scope top, normalize for-heads, destructure patterns.
 * @module jzify/hoist-vars
 */

import { bodyAt, rewriteChildren, withLoc } from '../src/ast.js'
import { spells } from '../src/prepare/rename.js'

// A `'[]'`-tagged node is ambiguous pre-prepare(): an array literal/destructure
// pattern (`[a, b]` → `['[]', commaSeqOrSingleElem]`, length ≤ 2 — empty `[]`
// is length 1, one element is length 2, 2+ elements comma-wrap into that one
// slot) and an element-access expression (`arr[i]` → `['[]', receiver, index]`,
// ALWAYS exactly length 3 — two separate args, never comma-wrapped) share the
// tag until prepare() splits them into `'['` (literal) vs `'[]'` (access).
// Length disambiguates: without it, `arr[i] = v` misclassifies as a
// destructuring assignment and gets walked as a pattern (`arr`/`i` treated as
// binding targets) instead of falling through to the plain-assignment path.
// Native jzify happens to reconstruct byte-identical IR either way for this
// shape (both the pattern-walk and the generic-transform fallback are no-ops
// on a receiver-name + literal-index pair) — masking it there; the self-compiled
// kernel exercises the (wrong) pattern-walk's own compiled path and diverges.
export const isDestructurePat = p =>
  Array.isArray(p) && ((p[0] === '[]' && p.length !== 3) || p[0] === '{}' || (p[0] === '=' && isDestructurePat(p[1])))

// A `var` of an arrow or a class expression stays one declaration where it stands
// (the compiler then sees a function or a class of that name, not a value some
// variable holds), which binds it from there on, where a `var` is undefined from
// the start of its function. The two differ only for a read that takes the
// undefined: one not as a callee, a constructor, a member's object, a base or
// the right of `instanceof`, each of which throws on undefined. Such a read can
// run first where it stands before the statement, or in a function declaration
// of the list (hoisted, callable from the start).
export const readsValue = (n, name, held = false) => {
  if (n === name) return !held
  if (!Array.isArray(n)) return false
  const op = n[0]
  // a declaration reads what it is given, not what it declares
  if (op === 'let' || op === 'const' || op === 'var') return n.some((d, i) => i > 0 && Array.isArray(d) && (d[0] === '=' ? readsValue(d[2], name, false) : readsValue(d, name, false)))
  if (op === '()' && n.length === 3) return readsValue(n[1], name, true) || readsValue(n[2], name, false)
  if (op === 'new') return readsValue(n[1], name, true)
  if (op === '.' || op === '[]' && n.length === 3) return readsValue(n[1], name, true) || op === '[]' && readsValue(n[2], name, false)
  if (op === 'instanceof') return readsValue(n[1], name, false) || readsValue(n[2], name, true)
  if (op === 'class') return readsValue(n[2], name, true) || readsValue(n[3], name, false)
  if (op === ':' || op === '?.') return readsValue(n[op === ':' ? 2 : 1], name, false)
  for (let i = 1; i < n.length; i++) if (readsValue(n[i], name, false)) return true
  return false
}
/** The declarator of a statement that binds one class expression and nothing else, the class nameless, of the binding's
 *  name or of a name of its own beside which it spells the binding's nowhere: it declares the class; null for any other. */
export const classBinding = (stmt) => {
  if (!Array.isArray(stmt) || stmt.length !== 2 || stmt[0] !== 'let' && stmt[0] !== 'const' && stmt[0] !== 'var') return null
  const d = stmt[1]
  if (!Array.isArray(d) || d[0] !== '=' || typeof d[1] !== 'string' || !Array.isArray(d[2]) || d[2][0] !== 'class') return null
  return d[2][1] == null || d[2][1] === d[1] || !spells(d[2], d[1]) ? d : null
}
const isFnDecl = (n) => Array.isArray(n) && ((n[0] === 'function' || n[0] === 'function*') && typeof n[1] === 'string' ||
  n[0] === 'async' && isFnDecl(n[1]) || n[0] === 'export' && isFnDecl(n[1]))
export const readUndefined = (list, at, name) => {
  for (let i = 1; i < list.length; i++) if (i < at ? readsValue(list[i], name, false) : i > at && isFnDecl(list[i]) && readsValue(list[i], name, false)) return true
  return false
}

// What a node rewrites to stands at its source position (ast.js withLoc).
export function hoistVars(node, names) { return withLoc(hoistVarsNode(node, names), node) }
function hoistVarsNode(node, names) {
  if (node == null || !Array.isArray(node)) return node
  const op = node[0]
  const own = bodyAt(node)
  if (own) {
    const inner = new Set(), out = node.map((part, i) => i === 0 ? part : hoistVars(part, i === own ? inner : names))
    if (inner.size) out[own] = prependDecls(out[own], inner)
    return out.every((part, i) => part === node[i]) ? node : out
  }
  if (op === 'in' || op === 'of') {
    let lhs = node[1]
    if (Array.isArray(lhs) && lhs[0] === 'var' && typeof lhs[1] === 'string' && lhs.length === 2) {
      names.add(lhs[1])
      lhs = lhs[1]
    } else if (Array.isArray(lhs) && lhs[0] === 'var' && lhs.length === 2 && isDestructurePat(lhs[1])) {
      // `for (var [a, b] of …)` — hoist the pattern's bindings, keep an
      // assignment-form head (the generic var branch DROPPED the declarator).
      lhs = hoistVarPattern(lhs[1], names)
    } else {
      lhs = hoistVars(lhs, names)
    }
    return [op, lhs, hoistVars(node[2], names)]
  }
  if (op === ':' && typeof node[1] === 'string') {
    const value = hoistVars(node[2], names)
    return value === node[2] ? node : [':', node[1], value]
  }
  if (op === '=' && Array.isArray(node[1]) && node[1][0] === 'var' && typeof node[1][1] === 'string' && node[1].length === 2) {
    names.add(node[1][1])
    return ['=', node[1][1], hoistVars(node[2], names)]
  }
  if (op === '=' && isDestructurePat(node[1])) {
    return ['=', hoistPattern(node[1], names), hoistVars(node[2], names)]
  }
  if (op === 'for') {
    const head = node[1]
    let h2
    const normalizedHead = normalizeForDeclHead(head, names) || normalizeForCommaHead(head, names)
    if (normalizedHead) {
      h2 = normalizedHead
    } else if (Array.isArray(head) && head[0] === 'var' && Array.isArray(head[1]) &&
        (head[1][0] === 'in' || head[1][0] === 'of') && typeof head[1][1] === 'string') {
      names.add(head[1][1])
      h2 = [head[1][0], head[1][1], hoistVars(head[1][2], names)]
    } else if (Array.isArray(head) && head[0] === 'var' && Array.isArray(head[1]) &&
        (head[1][0] === 'in' || head[1][0] === 'of') && isDestructurePat(head[1][1])) {
      // `for (var [a, b] of …)` / `for (var {x} in …)` — hoist the pattern's
      // bindings, keep an assignment-form head (a silently DROPPED head here
      // was the "'y' is not in scope" class).
      h2 = [head[1][0], hoistVarPattern(head[1][1], names), hoistVars(head[1][2], names)]
    } else if (Array.isArray(head) && head[0] === ';') {
      h2 = [';']
      for (let i = 1; i < head.length; i++) h2.push(hoistVars(head[i], names))
    } else {
      h2 = hoistVars(head, names)
    }
    return ['for', h2, hoistVars(node[2], names)]
  }
  // `export var x = 1, y` — the var splits into a hoisted `let` + in-place
  // assignment, so the `export` keyword can't stay on the declarator
  // (`export x = 1` is not JS). Assignments stay in place; the export moves
  // to a clause: `x = 1; export { x, y }` — live bindings, same semantics.
  // A function-valued declarator instead keeps decl+init together in place
  // (`export let f = fn`) so the compiler sees a function binding, not a
  // closure-valued global — mirrors the `;`-handler's arrow-in-place rule.
  if (op === 'export' && Array.isArray(node[1]) && node[1][0] === 'var') {
    const isFnInit = v => Array.isArray(v) && (v[0] === '=>' || v[0] === 'function')
    const stmts = [], exported = []
    for (let i = 1; i < node[1].length; i++) {
      const d = node[1][i]
      if (typeof d === 'string') { names.add(d); exported.push(d) }
      else if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') {
        if (isFnInit(d[2])) { stmts.push(['export', ['let', ['=', d[1], hoistVars(d[2], names)]]]); continue }
        names.add(d[1]); exported.push(d[1])
        stmts.push(['=', d[1], hoistVars(d[2], names)])
      } else if (Array.isArray(d) && d[0] === '=' && isDestructurePat(d[1])) {
        const local = new Set()
        stmts.push(['=', hoistVarPattern(d[1], local), hoistVars(d[2], names)])
        for (const n of local) { names.add(n); exported.push(n) }
      }
    }
    if (exported.length) stmts.push(['export', ['{}', exported.length === 1 ? exported[0] : [',', ...exported]]])
    if (!stmts.length) return null
    return stmts.length === 1 ? stmts[0] : [';', ...stmts]
  }
  if (op === 'var') {
    const decls = []
    for (let i = 1; i < node.length; i++) {
      const d = node[i]
      if (typeof d === 'string') { names.add(d); continue }
      if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') {
        names.add(d[1])
        decls.push(['=', d[1], hoistVars(d[2], names)])
        continue
      }
      // `var [a, b] = src` / `var {x} = src` — hoist every pattern binding,
      // keep the declarator as an assignment-form destructure (a silently
      // DROPPED declarator here was the "'b' is not in scope" class).
      if (Array.isArray(d) && d[0] === '=' && isDestructurePat(d[1])) {
        decls.push(['=', hoistVarPattern(d[1], names), hoistVars(d[2], names)])
      }
    }
    if (decls.length === 0) return null
    if (decls.length === 1) return decls[0]
    return [',', ...decls]
  }
  if (op === 'let' || op === 'const') {
    const decls = [op]
    for (let i = 1; i < node.length; i++) {
      const d = node[i]
      if (Array.isArray(d) && d[0] === '=' && isDestructurePat(d[1])) {
        decls.push(['=', hoistPattern(d[1], names), hoistVars(d[2], names)])
      } else {
        decls.push(hoistVars(d, names))
      }
    }
    return decls
  }
  if (op === ';') {
    const out = [op]
    for (let i = 1; i < node.length; i++) {
      const child = node[i]
      if (Array.isArray(child) && child[0] === 'var' && child.length === 2 &&
          Array.isArray(child[1]) && child[1][0] === '=' && typeof child[1][1] === 'string' &&
          Array.isArray(child[1][2]) && (child[1][2][0] === '=>' || child[1][2][0] === 'class') && !readUndefined(node, i, child[1][1])) {
        out.push(['let', ['=', child[1][1], hoistVars(child[1][2], names)]])
        continue
      }
      const c = hoistVars(child, names)
      // (an exported `var`'s assignments and its clause are statements of this list)
      if (Array.isArray(c) && c[0] === op) for (let k = 1; k < c.length; k++) out.push(withLoc(c[k], child))
      else if (c != null) out.push(c)
    }
    if (out.length === 1) return null
    if (out.length === 2) return out[1]
    return out
  }
  return rewriteChildren(node, hoistVars, names)
}

function hoistPattern(node, names) { return withLoc(hoistPatternNode(node, names), node) }
function hoistPatternNode(node, names) {
  if (node == null || !Array.isArray(node)) return node
  const op = node[0]
  if (op === '=') return ['=', hoistPattern(node[1], names), hoistVars(node[2], names)]
  if (op === ':') return [':', hoistVars(node[1], names), hoistPattern(node[2], names)]
  if (op === '...') return ['...', hoistPattern(node[1], names)]
  if (op === '[]' || op === '{}' || op === ',') return [op, ...node.slice(1).map(n => hoistPattern(n, names))]
  return hoistVars(node, names)
}

// `var`-declared pattern: every bare leaf in binding position is a hoisted
// name (the declarator itself becomes a plain assignment). let/const patterns
// keep hoistPattern above — their names are declared by the surviving `let`,
// so collecting them here would predeclare duplicates.
function hoistVarPattern(node, names) { return withLoc(hoistVarPatternNode(node, names), node) }
function hoistVarPatternNode(node, names) {
  if (typeof node === 'string') { names.add(node); return node }
  if (node == null || !Array.isArray(node)) return node
  const op = node[0]
  if (op === '=') return ['=', hoistVarPattern(node[1], names), hoistVars(node[2], names)]
  if (op === ':') return [':', hoistVars(node[1], names), hoistVarPattern(node[2], names)]
  if (op === '...') return ['...', hoistVarPattern(node[1], names)]
  if (op === '[]' || op === '{}' || op === ',') return [op, ...node.slice(1).map(n => hoistVarPattern(n, names))]
  return hoistVars(node, names)
}

export function prependDecls(body, names) { return withLoc(prependDeclsTo(body, names), body) }
function prependDeclsTo(body, names) {
  const decl = ['let', ...names]
  if (Array.isArray(body) && body[0] === ';') return [';', decl, ...body.slice(1)]
  if (Array.isArray(body) && body[0] === '{}') {
    const inner = body[1]
    if (Array.isArray(inner) && inner[0] === ';') return ['{}', [';', decl, ...inner.slice(1)]]
    if (inner == null) return ['{}', decl]
    return ['{}', [';', decl, inner]]
  }
  return body == null ? decl : [';', decl, body]
}

function normalizeForDeclHead(head, names) {
  if (!Array.isArray(head) || (head[0] !== 'var' && head[0] !== 'let' && head[0] !== 'const')) return null
  const kind = head[0]
  if (head.length === 2) {
    const expr = head[1]
    if (!Array.isArray(expr)) return null
    if (expr.length >= 3 && Array.isArray(expr[1]) &&
        (expr[1][0] === 'in' || expr[1][0] === 'of') && typeof expr[1][1] === 'string') {
      const iter = expr[1]
      return [iter[0], normalizeForDecl(kind, iter[1], names), hoistVars([expr[0], iter[2], ...expr.slice(2)], names)]
    }
    return null
  }
  if (head.length > 2 && Array.isArray(head[1]) &&
      (head[1][0] === 'in' || head[1][0] === 'of') && typeof head[1][1] === 'string') {
    const iter = head[1]
    return [iter[0], normalizeForDecl(kind, iter[1], names), hoistVars([',', iter[2], ...head.slice(2)], names)]
  }
  return null
}

function normalizeForCommaHead(head, names) {
  if (!Array.isArray(head) || head[0] !== ',' || head.length < 3) return null
  const iter = head[1]
  if (!Array.isArray(iter) || (iter[0] !== 'in' && iter[0] !== 'of') || typeof iter[1] !== 'string') return null
  return [iter[0], iter[1], hoistVars([',', iter[2], ...head.slice(2)], names)]
}

function normalizeForDecl(kind, name, names) {
  if (kind === 'var') {
    names.add(name)
    return name
  }
  return [kind, name]
}
