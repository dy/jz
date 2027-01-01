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
 * A function an object literal holds under a name (`{ tick: () => …, reset() { phase = 0 } }`)
 * that reads nothing of the functions around it, nor a receiver, is a module function too:
 * the property holds its name, and a call through the object is a call of it wherever the
 * object is known (plan/scope.js devirtHeldCalls).
 *
 * Runs after jzify, on its one form of a function (`const f = (…) => …`) and its
 * block-scoped declarations (bindings.js).
 *
 * @module prepare/lift-called
 */
import { argList, extractParams, collectAllBoundNames, isBlockBody, refsName, setCallArgs, siteArgs, ungroup } from '../ast.js'
import { liftedName } from '../function.js'
import { bindingsOf, find, within, SELF } from './bindings.js'
import { inlinableLambdaBody, hoistableLambdaBody } from '../compile/plan/inline.js'
import { DBG_INVARIANTS, assertPlaces } from '../debug.js'

const isArr = Array.isArray

/** Whether a function declares a function by name, or an object holds one: the pass has work only then. */
const holdsFunctions = (n, inside) => {
  if (!isArr(n)) return false
  if (n[0] === ':' && isArr(n[2]) && n[2][0] === '=>') return true
  if (inside && (n[0] === 'let' || n[0] === 'const'))
    for (let i = 1; i < n.length; i++) if (isArr(n[i]) && n[i][0] === '=' && typeof n[i][1] === 'string' && isArr(n[i][2]) && n[i][2][0] === '=>') return true
  const deeper = inside || n[0] === '=>'
  for (let i = 1; i < n.length; i++) if (holdsFunctions(n[i], deeper)) return true
  return false
}

export function liftCalled(ast) {
  if (DBG_INVARIANTS) assertPlaces(ast)
  if (!isArr(ast) || !holdsFunctions(ast, false)) return ast
  // (a module of one statement is that statement)
  const root = ast[0] === ';' ? ast : [';', ast]

  const { refs, cands, members, written, frames, inits, shorthand } = bindingsOf(root)
  if (!cands.length && !members.length) return ast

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
  // written out, or a member of `Math`, is written again where the function reads it: it stays
  // a constant of the function, as it was of the closure (`const mul = Math.imul` handed over
  // as an argument was called through a pointer). A function, a regex, and a name of the module's
  // or of a builtin's (`const m = Math`) are what the compiler resolves by the binding, and an
  // argument is no binding of them: the function that reads one stays a closure. Anything else is
  // a value.
  const initOf = (b) => ungroup(inits.get(b.scope)?.get(b.name))
  const ownMath = root.some(s => isArr(s) && s[0] === 'import' && refsName(s, 'Math'))
  const written0 = (r) => {
    const init = initOf(r.to)
    return isArr(init) && (init[0] === 'bool' || init[0] == null && init.length === 2 && (typeof init[1] === 'number' || typeof init[1] === 'string') ||
      init[0] === '.' && init[1] === 'Math' && !ownMath && !find('Math', r.scope))
  }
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
      for (const r of c.reads) if (!r.to.assigned && written0(r)) c.consts.add(r.to)
      for (const r of c.reads) if (keyed(r) || !written0(r)) c.consts.delete(r.to)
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
  // The functions that read a name of the functions around them, or a receiver.
  if (members.length) for (const r of refs) for (let f = r.scope.fn; f; f = f.up) if (SELF.has(r.name) || r.to && !within(r.to.scope.fn, f)) f.open = true
  const held = members.filter(m => !frames.get(m.arrow).open)
  if (!live.length && !held.length) return ast

  // Each a module function under a name of its own, its captures its first parameters;
  // each call names it and hands the captures over; the declaration goes.
  let uid = 0
  for (const c of live) c.lifted = liftedName(c.name, uid++)
  for (const c of live) for (const r of c.reads) if (c.consts.has(r.to)) r.parent[r.at] = [...initOf(r.to)]
  const out = []
  for (const c of live) {
    const caps = [...c.caps.keys()]
    for (const u of bound(c.scope, c.name).uses) {
      const call = u.parent
      call[1] = c.lifted
      setCallArgs(call, [...caps, ...siteArgs(call)])
    }
    const params = ['()', argList([...caps, ...extractParams(c.arrow[1])])]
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
  for (const m of held) out.push(['const', ['=', m.node[2] = liftedName(m.name, uid++), m.arrow]])
  return [';', ...out, ...root.slice(1)]
}
