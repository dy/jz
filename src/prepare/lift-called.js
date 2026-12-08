/**
 * Lambda-lift the functions a function declares and only ever calls.
 *
 *   const spectral = (n) => {
 *     const A = (i, j) => 1 / ((i + j) * (i + j + 1) / 2 + i + 1)
 *     const Au = (u, v) => { for (let i = 0; i < n; i++) { … A(i, j) * u[j] … } }
 *     …Au(u, w)…
 *   }
 *     ⇓
 *   const A⟨lf0⟩ = (i, j) => 1 / ((i + j) * (i + j + 1) / 2 + i + 1)     // module functions
 *   const Au⟨lf1⟩ = (n, u, v) => { for (let i = 0; i < n; i++) { … A⟨lf0⟩(i, j) * u[j] … } }
 *   const spectral = (n) => { …Au⟨lf1⟩(n, u, w)… }
 *
 * A function declared inside another is a closure value: every call of it goes
 * through the closure ABI with its arguments boxed, its parameters keep no kind,
 * and no pass inlines it. A program written as the body of a function (a bundler's
 * wrapper, a factory, a test's `main`) pays that for every function it holds. Where
 * the name is only ever called, the closure itself is observed nowhere: the
 * function is a module function, as `src/prepare/lift-iife.js` makes of an arrow
 * called where it stands, and what it read of the functions around it arrives as
 * leading arguments.
 *
 * A capture is passed BY VALUE at each call, which is what the closure would read
 * only while the captured binding never changes: one assigned anywhere after its
 * declaration keeps its function a closure (a callee could write it mid-call). At
 * each call the captured name must be the binding the declaration saw (no nearer
 * declaration of that spelling). A function that calls a lifted one takes that
 * one's captures as its own, so the set is solved to a fixpoint.
 *
 * Left as closures: a name used as a value anywhere (stored, passed, returned, a
 * member read off it), a name assigned, a body that reads `this`, `arguments` or
 * `super`, a capture the body declares again somewhere inside, and a declaration
 * that is no statement of a statement list.
 *
 * Runs after jzify, on its one form of a function (`const f = (…) => …`) and its
 * block-scoped declarations: a `let`/`const` binds in the list or the `for` that
 * holds it, a parameter in its arrow, a `catch`'s name in its handler.
 *
 * @module prepare/lift-called
 */
import { T, extractParams, collectParamName, collectParamNames, collectAllBoundNames, isBlockBody, MUTATE_OPS } from '../ast.js'
import { inlinableLambdaBody, hoistableLambdaBody } from '../compile/plan/inline.js'

const isArr = Array.isArray
const commaList = (items) => items.length === 0 ? null : items.length === 1 ? items[0] : [',', ...items]
const SELF = new Set(['this', 'arguments', 'super'])

/** Whether a function declares a function by name: the pass has work only then. */
const declaresNested = (n, inside) => {
  if (!isArr(n)) return false
  if (inside && (n[0] === 'let' || n[0] === 'const'))
    for (let i = 1; i < n.length; i++) if (isArr(n[i]) && n[i][0] === '=' && typeof n[i][1] === 'string' && isArr(n[i][2]) && n[i][2][0] === '=>') return true
  const deeper = inside || n[0] === '=>'
  for (let i = 1; i < n.length; i++) if (declaresNested(n[i], deeper)) return true
  return false
}

export function liftCalled(ast) {
  if (!isArr(ast) || !declaresNested(ast, false)) return ast
  // (a module of one statement is that statement)
  const root = ast[0] === ';' ? ast : [';', ast]

  // A scope: the names a list, a `for`, a handler or an arrow's parameters bind; `fn` the
  // arrow it is in (null at module level), each arrow `{ up }` under the one around it.
  const refs = []       // every name read or called inside a function: { name, scope, parent, at }
  const cands = []      // { name, scope, arrow, frame, decl, at, list }
  const written = []    // every name assigned inside a function: { name, scope }
  const frames = new Map()
  const inits = new Map()        // scope → name → what a `let` or a `const` of a function declares the name with
  const shorthand = new Set()    // the lists of an object literal's members: a name in one is a key too
  const find = (name, scope) => { for (let s = scope; s; s = s.up) if (s.names.has(name)) return s; return null }
  const within = (fn, frame) => { for (let f = fn; f; f = f.up) if (f === frame) return true; return false }
  const scoped = (up, fn) => ({ names: new Set(), up, fn })
  const declare = (stmts, scope) => { for (const s of stmts) if (isArr(s) && (s[0] === 'let' || s[0] === 'const')) collectParamNames(s, scope.names, 1) }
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
    if (typeof n === 'string') { if (scope.fn) refs.push({ name: n, scope, parent, at, direct }); return }
    if (!isArr(n)) return
    const op = n[0]
    // (a literal, a label and a property's name read no binding: analyze-scans.js findFreeVars)
    if (op == null || op === 'str' || op === '//' || op === 'break' || op === 'continue') return
    // (jzify's node for the receiver, where it kept one)
    if (SELF.has(op)) { if (scope.fn) refs.push({ name: op, scope, parent, at }); return }
    if (op === '.' || op === '?.') { walk(n[1], scope, n, 1); return }
    if (op === ':' && typeof n[1] === 'string') { walk(n[2], scope, n, 2); return }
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
        if (typeof d[1] !== 'string') walk(d[1], scope, d, 1)
        else if (scope.fn) {
          (inits.get(scope) ?? inits.set(scope, new Map()).get(scope)).set(d[1], d[2])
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
  walk(root, scoped(null, null), null, -1)
  if (!cands.length) return ast

  // What each binding is used for. A binding is its scope and its name.
  const key = new Map()   // scope → name → { uses, assigned, cand }
  const bound = (scope, name) => {
    let m = key.get(scope)
    if (!m) key.set(scope, m = new Map())
    let b = m.get(name)
    if (!b) m.set(name, b = { name, scope, uses: [], assigned: false, cand: null })
    return b
  }
  for (const r of refs) { const s = find(r.name, r.scope); r.to = s && s.fn ? bound(s, r.name) : null; if (r.to) r.to.uses.push(r) }
  for (const w of written) { const s = find(w.name, w.scope); if (s && s.fn) bound(s, w.name).assigned = true }
  const called = (r) => r.parent[0] === '()' && r.at === 1 && r.parent.length === 3
  // A function called only where it is declared, of a body that goes in place of its call, is
  // the local splice's (compile/plan/inline.js inlineLocalLambdas, the same tests): spliced, its
  // loop is the declaring function's own and its captures are that function's names. A harness's
  // `sweep` over a kernel, lifted and called at two sites, kept the kernel's helpers as calls
  // and ran 9% longer on one processor. The splice takes a block body where its call stands as
  // a statement it reaches (`direct`), or anywhere where the body is small and loop-free
  // (`hoistableLambdaBody`): a loop's body called under `+=`, in a test or inside a `do` it
  // leaves, and that function is lifted.
  const spliced = (c, b) => c.decl.length === 2 && extractParams(c.arrow[1]).every(p => typeof p === 'string') &&
    b.uses.every(u => u.scope.fn === c.scope.fn) && inlinableLambdaBody(c.arrow[2], extractParams(c.arrow[1])) &&
    (!isBlockBody(c.arrow[2]) || hoistableLambdaBody(c.arrow[2]) || b.uses.every(u => u.direct))
  // (a name declared twice in one list, or read as a value or assigned, which is no call of it, keeps its closure)
  for (const c of cands) { const b = bound(c.scope, c.name); b.cand = b.cand == null && b.uses.every(called) && !spliced(c, b) ? c : false }
  let live = cands.filter(c => bound(c.scope, c.name).cand === c)
  for (const c of live) {
    c.frame = frames.get(c.arrow)
    c.own = collectAllBoundNames(c.arrow)
    // what its body reads of the functions around it, the lifted functions it calls among them
    c.reads = []
    c.self = false
  }
  for (const r of refs) {
    if (!r.scope.fn) continue
    for (const c of live) {
      if (!within(r.scope.fn, c.frame)) continue
      if (SELF.has(r.name)) c.self = true
      // (a binding of the function's own, or of one inside it, is no capture)
      if (r.to && !within(r.to.scope.fn, c.frame)) c.reads.push(r)
    }
  }

  // What a capture is declared with decides how it crosses. A Number, a string or a Boolean
  // written out is written again where the function reads it: it stays a constant of the
  // function, as it was of the closure. A function, a regex, and a name of the module's or of a
  // builtin's (`const m = Math`) are what the compiler resolves by the binding, and an argument
  // is no binding of them: the function that reads one stays a closure. Anything else is a value.
  const initOf = (b) => inits.get(b.scope)?.get(b.name)
  const written0 = (init) => isArr(init) && (init[0] === 'bool' || init[0] == null && init.length === 2 && (typeof init[1] === 'number' || typeof init[1] === 'string'))
  const value = (b, deep = 0) => {
    const init = initOf(b)
    if (isArr(init)) return init[0] !== '=>' && init[0] !== '//'
    if (typeof init !== 'string') return true   // a parameter, a pattern's name, a loop's, a handler's, a `let` given nothing
    // (an alias: of a function's binding, a value where that one is)
    const s = find(init, b.scope)
    return !!(s && s.fn) && deep < 8 && value(bound(s, init), deep + 1)
  }
  const keyed = (r) => r.parent[0] === '{}' || shorthand.has(r.parent)

  // The captures of each, through the lifted functions it calls, until no function drops out.
  for (let again = true; again;) {
    again = false
    for (const c of live) {
      c.caps = new Map()
      // (the constants written out that it reads: each read becomes the constant, but one that is a key as well)
      c.consts = new Set()
      for (const r of c.reads) if (!r.to.assigned && written0(initOf(r.to))) c.consts.add(r.to)
      for (const r of c.reads) if (keyed(r)) c.consts.delete(r.to)
    }
    for (let grew = true; grew;) {
      grew = false
      for (const c of live) for (const r of c.reads) {
        const lifted = r.to.cand && live.includes(r.to.cand) ? r.to.cand : null
        // (two bindings of one spelling: a callee's call names another than its declaration saw, so it drops below and the captures are solved again)
        const add = (b) => { if (!c.caps.has(b.name)) { c.caps.set(b.name, b); grew = true } }
        // (a callee declared outside this function captured nothing declared inside it)
        if (lifted) for (const b of lifted.caps.values()) add(b); else if (!c.consts.has(r.to)) add(r.to)
      }
    }
    const ok = (c) => {
      if (c.self) return false
      for (const b of c.caps.values()) {
        if (b.assigned || c.own.has(b.name) || !value(b)) return false
        // (each call names the binding the declaration saw)
        for (const u of bound(c.scope, c.name).uses) if (find(b.name, u.scope) !== b.scope) return false
      }
      return true
    }
    const kept = live.filter(ok)
    if (kept.length !== live.length) { for (const c of live) if (!kept.includes(c)) bound(c.scope, c.name).cand = false; live = kept; again = true }
  }
  if (!live.length) return ast

  // Each a module function under a name of its own, its captures its first parameters;
  // each call names it and hands the captures over; the declaration goes.
  let uid = 0
  for (const c of live) c.lifted = `${c.name}${T}lf${uid++}`
  for (const c of live) for (const r of c.reads) if (c.consts.has(r.to)) r.parent[r.at] = [...initOf(r.to)]
  const out = []
  for (const c of live) {
    const caps = [...c.caps.keys()]
    for (const u of bound(c.scope, c.name).uses) {
      const call = u.parent, args = call[2] == null ? [] : isArr(call[2]) && call[2][0] === ',' ? call[2].slice(1) : [call[2]]
      call[1] = c.lifted
      call[2] = commaList([...caps, ...args])
    }
    const params = ['()', commaList([...caps, ...extractParams(c.arrow[1])])]
    // (the marks jzify left on the parameter list stay on it)
    if (isArr(c.arrow[1])) for (const k of Object.keys(c.arrow[1])) if (isNaN(+k)) params[k] = c.arrow[1][k]
    c.arrow[1] = params
    out.push(['const', ['=', c.lifted, c.arrow]])
    c.decl[c.at] = null
  }
  for (const c of live) {
    const d = c.decl, rest = d.filter((x, i) => i === 0 || x != null)
    if (rest.length === d.length) continue
    const i = c.list.indexOf(d)
    if (rest.length > 1) { d.length = 0; for (const x of rest) d.push(x) } else if (i > 0) c.list.splice(i, 1)
  }
  return [';', ...out, ...root.slice(1)]
}
