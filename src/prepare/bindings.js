/**
 * The names of a module after jzify, each with the scope it is read in.
 *
 * jzify leaves one form of a function (`const f = (…) => …`) and block-scoped
 * declarations: a `let` or a `const` binds in the list or the `for` that holds
 * it, a parameter in its arrow, a `catch`'s name in its handler. A binding is its
 * scope and its name: `find(name, scope)` answers the scope a name read there
 * binds in, null for one the module does not declare.
 *
 * @module prepare/bindings
 */
import { commaList, extractParams, collectParamName, collectParamNames, isBlockBody, MUTATE_OPS } from '../ast.js'

const isArr = Array.isArray
export const SELF = new Set(['this', 'arguments', 'super'])

/** The scope a name read in `scope` binds in. */
export const find = (name, scope) => { for (let s = scope; s; s = s.up) if (s.names.has(name)) return s; return null }
/** Whether the function `fn` is `frame` or stands inside it. */
export const within = (fn, frame) => { for (let f = fn; f; f = f.up) if (f === frame) return true; return false }

/**
 * The module's `root`, a statement list, read once.
 *
 * A scope is `{ names, up, fn }`: what it binds, the scope around it, the function it is
 * in (`{ up }`, null at the module's level). `all`: the names the module's own statements
 * read are listed too, not a function's alone.
 */
export function bindingsOf(root, all = false) {
  const refs = []       // every name read, called, assigned or bound by a pattern: { name, scope, parent, at, direct }
  const starts = []     // where in `refs` each statement of the module begins
  const cands = []      // the functions a function declares by name: { name, scope, arrow, frame, decl, at, list }
  const written = []    // every name assigned inside a function: { name, scope }
  const frames = new Map()       // arrow → the function it is
  const inits = new Map()        // scope → name → what a `let` or a `const` of a function declares the name with
  const shorthand = new Set()    // the lists of an object literal's members: a name in one is a key too
  const members = []    // the functions an object literal holds under a name: { name, arrow, node }, `node` the pair
  const scoped = (up, fn) => ({ names: new Set(), up, fn })
  const init = (scope, name, value) => { (inits.get(scope) ?? inits.set(scope, new Map()).get(scope)).set(name, value) }
  const module = scoped(null, null)
  const declare = (stmts, scope) => { for (let s of stmts) {
    if (isArr(s) && s[0] === 'export') s = s[1]
    if (isArr(s) && (s[0] === 'let' || s[0] === 'const')) collectParamNames(s, scope.names, 1)
  } }
  const assign = (target, scope) => {
    if (!scope.fn) return
    const names = new Set()
    if (typeof target === 'string') names.add(target)
    else if (isArr(target) && (target[0] === '{}' || target[0] === '[]' && target.length === 2 || target[0] === ',')) collectParamName(target, names)
    for (const name of names) written.push({ name, scope })
  }

  // (`direct`: `n` stands where the local splice reaches a call, a statement of a function's body through
  // its lists, loops and arms, the value of a lone declaration or of an assignment: plan/inline.js inlineInStmt)
  const walk = (n, scope, parent, at, direct = false) => {
    if (typeof n === 'string') { if (all || scope.fn) refs.push({ name: n, scope, parent, at, direct }); return }
    if (!isArr(n)) return
    const op = n[0]
    // (a literal, a label and a property's name read no binding: analyze-scans.js findFreeVars)
    if (op == null || op === 'str' || op === '//' || op === 'break' || op === 'continue') return
    // (jzify's node for the receiver, where it kept one)
    if (SELF.has(op)) { if (scope.fn) refs.push({ name: op, scope, parent, at }); return }
    if (op === '.' || op === '?.') { walk(n[1], scope, n, 1); return }
    if (op === ':' && typeof n[1] === 'string') {
      if (isArr(n[2]) && n[2][0] === '=>' && (parent[0] === '{}' || shorthand.has(parent))) members.push({ name: n[1], arrow: n[2], node: n })
      walk(n[2], scope, n, 2)
      return
    }
    if (op === 'label') { walk(n[2], scope, n, 2); return }
    if (op === '=>') {
      const frame = { up: scope.fn }, inner = scoped(scope, frame)
      frames.set(n, frame)
      collectParamNames(extractParams(n[1]), inner.names)
      walk(n[1], inner, n, 1)
      walk(n[2], inner, n, 2, isBlockBody(n[2]))
      return
    }
    if (op === ';' || op === '{}') {
      const inner = scoped(scope, scope.fn)
      declare(op === ';' ? n.slice(1) : isArr(n[1]) && n[1][0] === ';' ? n[1].slice(1) : n.slice(1), inner)
      for (let i = 1; i < n.length; i++) walk(n[i], inner, n, i, direct)
      return
    }
    if (op === 'for') {
      const inner = scoped(scope, scope.fn), head = n[1]
      if (isArr(head) && (head[0] === ';' || head[0] === 'of' || head[0] === 'in')) {
        declare([head[1]], inner)
        // (a loop over a name declared elsewhere writes it each round)
        if (head[0] !== ';' && !(isArr(head[1]) && (head[1][0] === 'let' || head[1][0] === 'const'))) assign(head[1], inner)
        for (let i = 1; i < head.length; i++) walk(head[i], inner, head, i)
      } else walk(head, inner, n, 1)
      for (let i = 2; i < n.length; i++) walk(n[i], inner, n, i, direct)
      return
    }
    if (op === 'catch') {
      // (the handler's name binds in the handler: `[catch, name, handler]`)
      const inner = scoped(scope, scope.fn)
      if (n.length === 3) collectParamName(n[1], inner.names)
      for (let i = 1; i < n.length; i++) walk(n[i], inner, n, i)
      return
    }
    if (op === 'let' || op === 'const') {
      // (a declaration under a statement no case above names binds where it stands)
      collectParamNames(n, scope.names, 1)
      for (let i = 1; i < n.length; i++) {
        const d = n[i]
        if (!isArr(d) || d[0] !== '=') { if (typeof d !== 'string') walk(d, scope, n, i); continue }
        if (typeof d[1] !== 'string') {
          walk(d[1], scope, d, 1)
          // (`{ imul, floor: fl } = Math` declares two names with two members)
          if (scope.fn && d[1][0] === '{}' && typeof d[2] === 'string') for (const m of commaList(d[1][1])) {
            const name = typeof m === 'string' ? m : isArr(m) && m[0] === ':' && typeof m[1] === 'string' ? m[2] : null
            if (typeof name === 'string') init(scope, name, ['.', d[2], typeof m === 'string' ? m : m[1]])
          }
        } else if (scope.fn) {
          init(scope, d[1], d[2])
          if (isArr(d[2]) && d[2][0] === '=>' && parent && parent[0] === ';') cands.push({ name: d[1], scope, arrow: d[2], frame: null, decl: n, at: i, list: parent })
        }
        walk(d[2], scope, d, 2, direct && n.length === 2)
      }
      return
    }
    if (op === ',' && parent && parent[0] === '{}') shorthand.add(n)
    if (MUTATE_OPS.has(op)) assign(n[1], scope)
    // (a call's own name, an assignment's value, a `while`'s body, an `if`'s arms)
    for (let i = 1; i < n.length; i++) walk(n[i], scope, n, i, direct && (op === '()' ? i === 1 : op === '=' || op === 'while' ? i === 2 : op === 'if' && i > 1))
  }
  declare(root.slice(1), module)
  for (let i = 1; i < root.length; i++) { starts.push(refs.length); walk(root[i], module, root, i) }
  return { refs, starts, module, cands, members, written, frames, inits, shorthand }
}
