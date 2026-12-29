// The calls of the dynamic helpers a module's loops make with no advisory at them, by function
// (test/silent-cliffs.js holds the bench corpus by it, test/data-forms.js the data forms).
// Read right after the compile: a function's name is the session's.
import { userName } from '../src/ctx.js'

// A function by the name an advisory gives it: the program's own (`f`, `P.get`), or, for one the
// compiler named (a closure, a dispatcher), its name in the module, the compiler's private mark
// written `~`; one of the compiler's own modules after `jz:`.
const nameOf = (fn, own) => (own ? 'jz:' : '') + (userName(fn) ?? fn.replace(/[\ue000-\uf8ff]/g, '~'))

/** `{ fn: { call: count } }` of `inspect.asked` (src/compile/plan/advise.js adviseDynamicLoops): a
 *  helper called under a test's arm is `helper?`, one each round `helper`, one each round whose
 *  position a pass lost, which its function's advisory tells of alone, `helper@`. */
export const silentRows = (asked) => {
  const rows = {}
  for (const { fn, helper, arm, own, told } of asked) {
    if (told) continue
    const row = rows[nameOf(fn, own)] ??= {}, call = helper + (arm ? '?' : own ? '' : '@')
    row[call] = (row[call] || 0) + 1
  }
  return Object.fromEntries(Object.entries(rows).map(([fn, calls]) => [fn, Object.fromEntries(Object.entries(calls).sort())]))
}
