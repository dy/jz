/**
 * A module's own statements, in the form the compiler takes: each loop a function
 * called there, and every name a block declares a name of the module.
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
 *   let j = 1                                 let j = 1
 *   if (at) { let j = 5; next = () => j++ }   if (at) { let j_0 = 5; next = () => j_0++ }
 *
 * What is left are blocks that run once at most, so what one declares is one binding, a
 * module's like the others: a global a function reads, a function called by its name. A
 * module has one binding of a name, so a name spelled anywhere outside its block, or one
 * the language gives, takes a spelling of its own in it.
 *
 * Runs after jzify, on its one form of a function and of a declaration.
 *
 * @module prepare/module-code
 */
import { moduleStmts, collectParamNames, withLoc } from '../ast.js'
import { START_LOOP } from '../function.js'
import { bindingsOf, find } from './bindings.js'
import { rename } from './rename.js'
import { isGlobalName } from './state.js'
import { ctx } from '../ctx.js'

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

export const moduleCode = (ast) => blockNames(loopFunctions(ownNames(ast)))

/** The module's statements with each that holds a loop in a function of its own. */
function loopFunctions(ast) {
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
    const name = START_LOOP + uid++
    out.push(withLoc(['const', ['=', name, withLoc(['=>', ['()', null], ['{}', [';', ...body]]], at)]], at), withLoc(['()', name, null], at))
  }
  return withLoc([';', ...out], ast)
}

/** The module's statements with a spelling of its own for each variable the module declares under a name the language
 *  gives (`var fs`, `const Map = …`) and a statement above the declaration reads: a function up there is prepared before
 *  the declaration takes the name. One that holds the language's own (`const Map = globalThis.Map`) stays it. An export
 *  keeps the name the host reads. */
const holdsOwn = (d, name) => isArr(d) && d[0] === '=' && (d[1] === name ? isArr(d[2]) && d[2][0] === '.' && d[2][2] === name : isArr(d[1]) && typeof d[2] === 'string')
function ownNames(ast) {
  if (ctx.module.inStd) return ast   // (a module of the library's gives the names it declares)
  const list = moduleStmts(ast)
  if (!list) return ast
  const map = new Map()
  let spelled = null
  for (let k = 1; k < list.length; k++) {
    const s = isArr(list[k]) && list[k][0] === 'export' ? list[k][1] : list[k]
    if (!isDecl(s)) continue
    for (const d of s.slice(1)) for (const name of collectParamNames([d])) {
      if (map.has(name) || !isGlobalName(name) || holdsOwn(d, name) || !list.slice(0, k).some(above => words(above).has(name))) continue
      spelled ??= words(ast)
      let to, i = 0
      do to = `${name}_${i++}`; while (spelled.has(to))
      map.set(name, to)
      spelled.set(to, 1)
    }
  }
  if (!map.size) return ast
  for (const e of ctx.transform.classes?.values() ?? []) if (e.module === ctx.module.currentPrefix && map.has(e.factory)) e.factory = map.get(e.factory)
  const out = []
  for (const s of list) {
    if (!isArr(s) || !MODULE_FORMS.has(s[0])) { out.push(rename(s, map)); continue }
    if (s[0] !== 'export') { out.push(s); continue }
    const [, of] = s
    if (isDecl(of)) {
      const taken = [...collectParamNames(of, new Set(), 1)].filter(name => map.has(name))
      if (!taken.length) { out.push(withLoc(['export', rename(of, map)], s)); continue }
      const kept = [...collectParamNames(of, new Set(), 1)].map(name => map.has(name) ? ['as', map.get(name), name] : name)
      out.push(rename(of, map), withLoc(['export', ['{}', kept.length > 1 ? [',', ...kept] : kept[0]]], s))
    } else if (isArr(of) && of[0] === '{}') {
      const names = isArr(of[1]) && of[1][0] === ',' ? of[1].slice(1) : [of[1]]
      const kept = names.map(n => typeof n === 'string' ? map.has(n) ? ['as', map.get(n), n] : n : isArr(n) && n[0] === 'as' && map.has(n[1]) ? ['as', map.get(n[1]), n[2]] : n)
      out.push(withLoc(['export', ['{}', kept.length > 1 ? [',', ...kept] : kept[0]]], s))
    } else if (isArr(of) && of[0] === 'default') out.push(withLoc(['export', ['default', rename(of[1], map, false)]], s))
    else out.push(isArr(of) && of[0] !== 'from' ? withLoc(['export', rename(of, map)], s) : s)
  }
  return withLoc([';', ...out], ast)
}

// Each word of a tree, its names among them, counted into `out`.
const words = (n, out = new Map()) => {
  if (typeof n === 'string') out.set(n, (out.get(n) ?? 0) + 1)
  else if (isArr(n)) for (let i = 1; i < n.length; i++) words(n[i], out)
  return out
}
/** What a block or a handler declares for itself. */
const declaredIn = (n) => {
  if (n[0] === 'catch') return collectParamNames([n[1]])
  const out = new Set()
  if (n[0] === '{}' || n[0] === ';') for (const s of n[0] === '{}' && isArr(n[1]) && n[1][0] === ';' ? n[1] : n) if (isDecl(s)) collectParamNames(s, out, 1)
  return out
}

/** The module's statements with no name of a block's spelled outside the block. */
function blockNames(ast) {
  let spelled = null
  const own = (n) => {
    if (leaf(n) || FNS.has(n[0])) return n
    const map = new Map(), names = declaredIn(n)
    if (names.size) {
      spelled ??= words(ast)
      const here = words(n)
      for (const name of names) {
        if (spelled.get(name) === here.get(name) && !isGlobalName(name)) continue
        let to, i = 0
        do to = `${name}_${i++}`; while (spelled.has(to))
        map.set(name, to)
        spelled.set(to, here.get(name))
      }
    }
    let out = map.size ? rename(n, map) : n
    for (let i = 1; i < out.length; i++) { const c = own(out[i]); if (c !== out[i]) { if (out === n) out = withLoc(n.slice(), n); out[i] = c } }
    return out
  }
  const list = moduleStmts(ast)
  if (!list) return ast
  const out = list.map(s => isArr(s) && MODULE_FORMS.has(s[0]) || isDecl(s) ? s : own(s))
  return out.some((s, i) => s !== list[i]) ? withLoc([';', ...out], ast) : ast
}
