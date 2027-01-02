/**
 * What no walk of the summary reached never runs: a function or a closure no call it followed, no escape and no
 * export names (summary/index.js `reached`). Its body is one trap, so what it alone called goes with it: the runtime
 * parts it asked for, the closures it made, the functions a class never made still names in its dispatch. Left
 * standing, such a body is compiled as code of no known kind, the largest form there is; kept as a trap, a call the
 * summary had missed stops the program where it is made.
 *
 * The value of a closure nothing runs is still one the program holds, compares and takes as a key: where it read what a
 * function around it declares, each making of it is another value, and a method's bound form answers `instanceof` as the
 * method does (ast.js trapBody).
 *
 * A read of `constructor` answers the class itself (jzify/classes.js), where a method's bound form calls the method: no
 * call of the member shows until the plan writes one of a read that is called (`new a.constructor(…)`), so the member
 * stands while a read of it runs.
 *
 * The compiler's own modules (`jz:…`, sig.std) stand as they are: the summary follows some of them by what they answer
 * and walks no body of theirs (an iterator's record, summary/index.js `iterSite`).
 *
 * What a class holds for one that derives it as a value (ast.js `MAKE`, `ALL`) is read there to be called: held where
 * nothing calls it, it is no store of the program's.
 *
 * @module compile/plan/unreached
 */
import { ctx } from '../../ctx.js'
import { ALL, BIND, CLASS_T, collectAllBoundNames, genMarkOf, MAKE, trapBody, trapValue } from '../../ast.js'
import { findFreeVars } from '../analyze-scans.js'
import { invalidateRewrittenBody, setFuncBody } from '../analyze/body-facts.js'

const isArr = Array.isArray
const isTrap = (body) => trapValue(body) !== undefined
const UNDEF = () => [, undefined]
const CONSTRUCTOR = CLASS_T + 'constructor'
/** The trap in place of the body of a closure made in `f`. `declared` holds the names `f` and what it makes declare. */
const trapOf = (arrow, f, declared) => {
  const read = []
  findFreeVars(arrow, new Set(), read, declared)
  const trap = trapBody(f.name.endsWith(BIND) ? ['str', f.name.slice(0, -BIND.length)] : read.length ? [, 1] : null)
  if (arrow[2].noProto) trap.noProto = true
  return trap
}

/** Empty every function and closure the summary never reached, `ast`'s own among them. Returns whether any was. */
export const dropUnreached = (ast) => {
  const { summary } = ctx
  if (!summary?.unreached) return false
  let changed = false
  // a parameter's default runs in the body that is gone (its place in the list stays: a function's `length` counts to it)
  const undefault = (params) => {
    if (!isArr(params)) return
    if (params[0] === '=' && typeof params[1] === 'string') { params[2] = UNDEF(); return }
    for (let i = 1; i < params.length; i++) undefault(params[i])
  }
  const uncalled = (st) => st[0] === '=' && isArr(st[1]) && st[1][0] === '.' && (st[1][2] === MAKE || st[1][2] === ALL) &&
    summary.unreached(isArr(st[2]) ? summary.closureIdOfBody(st[2][2]) : st[2])
  const walk = (n, f) => {
    let any = false
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (!isArr(c) || c[0] === 'str') continue
      if (n[0] === ';' && uncalled(c)) { n.splice(i--, 1); any = true; continue }
      if (c[0] === '=>') {
        const id = isTrap(c[2]) ? undefined : summary.closureIdOfBody(c[2])
        if (id !== undefined && summary.unreached(id)) { c[2] = trapOf(c, f, namesOf(f)); undefault(c[1]); any = true; continue }
      }
      if (walk(c, f)) any = true
    }
    return any
  }
  let named = null, names = null
  const namesOf = (f) => named === f ? names : (named = f, names = new Set([...collectAllBoundNames(f.body, new Set(f.sig?.params?.map(p => p.name)))].filter(n => !ctx.scope.globals.has(n))))
  for (const f of ctx.funcs.list) {
    if (!f.body || f.raw || isTrap(f.body)) continue
    if (summary.unreached(f.name) && !(f.name.endsWith(CONSTRUCTOR) && summary.reaches(f.name + BIND))) {
      if (f.defaults) for (const p of Object.keys(f.defaults)) f.defaults[p] = UNDEF()
      const mark = genMarkOf(f.body)
      setFuncBody(f, trapBody(mark && ['str', mark]))
      changed = true
      continue
    }
    const held = [null, f.body]
    if (!walk(held, f)) continue
    changed = true
    if (held[1] !== f.body) setFuncBody(f, held[1])
    else invalidateRewrittenBody(f.body)
  }
  for (const body of [ast, ...(ctx.module.moduleInits ?? [])]) if (isArr(body) && !body.std && walk([null, body], { name: '', body })) changed = true
  return changed
}
