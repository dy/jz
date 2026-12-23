/**
 * A loop among a module's own statements is a function the module calls there.
 *
 *   const TABLE = new Uint32Array(256)
 *   let c = 0
 *   for (let n = 0; n < 256; n++) { c = n; …; TABLE[n] = c }
 *   export const at = (x) => TABLE[x & 255]
 *     ⇓
 *   const TABLE = new Uint32Array(256)
 *   const ⟨loop0⟩ = () => { let c = 0; for (let n = 0; n < 256; n++) { c = n; …; TABLE[n] = c } }
 *   ⟨loop0⟩()
 *   export const at = (x) => TABLE[x & 255]
 *
 * A module's binding is a wasm global, which every function may read and write. A
 * counter kept in one is a float loaded and stored each round, and nothing the
 * compiler proves of a function's own names (a counter's range, an index within
 * its array, a loop in lanes, a binding of its own each round for a closure to
 * capture) is said of it. In a function called where the loop stood the names are
 * the function's own, and the function, called once, is put back in the start.
 *
 * With the loop go the module's scalars that no function reads and the module does
 * not export, each with every statement from its first use to its last. An array, an
 * object and a function stay the module's: what is known of a module's constant is
 * more than what is known of a local (an address, a layout, a direct call). So does
 * a name whose uses lie on both sides of a statement that must stay, and it is then
 * read and written in the loop as the global it is.
 *
 * Runs after jzify, on its one form of a function and of a declaration.
 *
 * @module prepare/module-loops
 */
import { T, moduleStmts, collectParamNames, withLoc } from '../ast.js'
import { bindingsOf, find } from './bindings.js'

const isArr = Array.isArray
const LOOPS = new Set(['for', 'while', 'do'])
const FNS = new Set(['=>', 'function', 'function*', 'class'])
// what a declaration's value makes, where the module keeps the name: an array, an object, a function
const MADE = new Set(['[', '{}', 'new', ...FNS])
const MODULE_FORMS = new Set(['import', 'export', 'default', 'from'])
const leaf = (n) => !isArr(n) || n[0] == null || n[0] === 'str' || n[0] === '//'
const isDecl = (s) => isArr(s) && (s[0] === 'let' || s[0] === 'const')

/** Whether the code of `n` itself, no function in it, holds a node of `ops`. */
const holds = (n, ops) => {
  if (leaf(n)) return false
  if (ops.has(n[0]) || n[0] === '[]' && n.length < 3 && ops.has('[')) return true
  if (FNS.has(n[0])) return false
  for (let i = 1; i < n.length; i++) if (holds(n[i], ops)) return true
  return false
}

/** The module's statements with each that holds a loop in a function of its own. */
export function loopFunctions(ast) {
  const list = moduleStmts(ast)
  if (!list || !list.some(s => holds(s, LOOPS))) return ast
  // each declarator a statement: what one name needs, the others do not
  const stmts = []
  for (const s of list)
    if (isDecl(s) && s.length > 2) for (let i = 1; i < s.length; i++) stmts.push(withLoc([s[0], s[i]], isArr(s[i]) && s[i].loc != null ? s[i] : s))
    else stmts.push(s)

  // Each name of the module: where it is declared, its uses from `first` to `last`, and whether it stays the module's.
  const names = new Map(), read = []     // `read`: the names each statement uses
  const stays = stmts.map(s => isArr(s) && MODULE_FORMS.has(s[0]))     // the statements that hold their place among the module's
  const { refs, starts, module } = bindingsOf([';', ...stmts], true)
  for (const name of module.names) names.set(name, { decl: -1, first: stmts.length, last: -1, kept: false })
  stmts.forEach((s, i) => {
    const seen = []
    for (let k = starts[i], end = i + 1 < starts.length ? starts[i + 1] : refs.length; k < end; k++) {
      if (find(refs[k].name, refs[k].scope) !== module) continue
      const r = names.get(refs[k].name)
      // (a name a function reads, or the module exports)
      if (refs[k].scope.fn || stays[i]) r.kept = true
      if (i < r.first) r.first = i
      if (i > r.last) { r.last = i; seen.push(r) }
    }
    read.push(seen)
    if (!isDecl(s)) return
    const d = s[1], target = isArr(d) && d[0] === '=' ? d[1] : d
    for (const name of collectParamNames([target])) {
      const r = names.get(name)
      if (r.decl >= 0 || target !== name || target !== d && holds(d[2], MADE)) r.kept = true
      r.decl = i
    }
  })
  const fnAt = stmts.map(s => isArr(s) && s[0] === 'function' || isDecl(s) && isArr(s[1]) && s[1][0] === '=' && isArr(s[1][2]) && s[1][2][0] === '=>')
  // (a store to a member of what the module keeps declares it, a function's static, an object's key: the
  // compiler reads those off the module's own statements)
  stmts.forEach((s, i) => { if (isArr(s) && s[0] === '=' && isArr(s[1]) && s[1][0] === '.' && names.get(s[1][1])?.kept) stays[i] = true })

  // The runs of statements that go into a function: a loop's, grown over each scalar it uses. A name that
  // cannot go stays the module's, and its declaration then holds its place, so the runs are drawn again.
  const inert = (r) => { const d = stmts[r.decl][1]; return !isArr(d) || leaf(d[2]) && typeof d[2] !== 'string' }
  let runs = [], moved = new Set()
  for (let again = true; again;) {
    again = false
    runs = []
    moved = new Set()
    for (const r of names.values()) if (r.kept && r.decl >= 0 && !fnAt[r.decl]) stays[r.decl] = true
    for (let i = 0; i < stmts.length && !again; i++) {
      if (stays[i] || !holds(stmts[i], LOOPS) || runs.length && i <= runs[runs.length - 1].to) continue
      const run = { from: i, to: i, own: new Set() }
      // (`at`: the statements whose names are still to be asked, from the loop outwards)
      for (const at = [i]; at.length && !again;) {
        for (const r of read[at.pop()]) {
          if (r.kept || r.decl < 0 || run.own.has(r)) continue
          // (a declaration of nothing, or of a written-out value, goes to the first use; another runs where it stands)
          const lo = Math.min(inert(r) ? r.first : r.decl, run.from), hi = Math.max(r.last, run.to)
          let free = true
          for (let k = lo; k <= hi; k++) if (stays[k]) free = false
          if (!free) { r.kept = again = true; break }
          run.own.add(r)
          while (run.from > lo) at.push(--run.from)
          while (run.to < hi) at.push(++run.to)
        }
      }
      if (again) break
      // (two runs that meet are one)
      while (runs.length && runs[runs.length - 1].to >= run.from) {
        const last = runs.pop()
        run.from = Math.min(run.from, last.from)
        for (const r of last.own) run.own.add(r)
      }
      runs.push(run)
    }
  }
  if (!runs.length) return ast
  for (const run of runs) for (const r of run.own) if (r.decl < run.from || r.decl > run.to) moved.add(r.decl)

  const out = []
  let uid = 0
  for (let i = 0, k = 0; i < stmts.length; i++) {
    const run = runs[k]
    if (!run || i < run.from) { if (!moved.has(i)) out.push(stmts[i]); continue }
    const body = [], at = stmts.slice(run.from, run.to + 1).find(s => holds(s, LOOPS))
    for (const r of run.own) if (moved.has(r.decl)) body.push(stmts[r.decl])
    for (; i <= run.to; i++) if (!moved.has(i)) (fnAt[i] ? out : body).push(stmts[i])
    i--
    k++
    const name = `${T}loop${uid++}`
    out.push(withLoc(['const', ['=', name, withLoc(['=>', ['()', null], ['{}', [';', ...body]]], at)]], at), withLoc(['()', name, null], at))
  }
  return withLoc([';', ...out], ast)
}
