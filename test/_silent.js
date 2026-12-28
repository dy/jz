// The functions of a module whose loops call a dynamic helper while no advisory names them
// (test/silent-cliffs.js holds the bench corpus by it, test/data-forms.js the data forms).
// Read right after the compile: a function's name is the session's.
import { ctx, userName } from '../src/ctx.js'
import { dynamicLoopCalls } from '../src/compile/plan/advise.js'

// The advisories that name such a place.
const EXPLAINS = /^(?:deopt-|shape-lost$|array-open$|class-generic$)/
// Whether it is one of the compiler's own modules' (`jz:async`): no advisory names it, the program cannot change it.
const own = (name) => !!ctx.funcs.map.get(name.replace(/^\$/, ''))?.sig?.std
// A function of the module by the name an advisory gives it: the program's own (`f`, `P.get`),
// or, for one the compiler named (a closure, a dispatcher), its name in the module, the
// compiler's private mark written `~`.
const listed = (name) => name.replace(/^\$/, '').replace(/[-]/g, '~')

/** `{ rows: { fn: { helper: calls } }, answered }` of the module `tree` (parsed WAT) compiled with the
 *  session's sink `entries`: the functions no advisory names, and how many more one answers for. */
export const silentRows = (tree, entries) => {
  const explained = new Set(entries.filter(w => EXPLAINS.test(w.code) && w.fn != null).map(w => listed(String(w.fn))))
  const rows = {}, told = new Set()
  let answered = 0
  // (an advisory is told once a place and text: of the copies a specialization made, `f$s0` and `f$s1`, by one's name)
  const telling = (name, calls) => `${name.replace(/(?:\$s\d+)+$/, '')} ${Object.entries(calls).filter(([h]) => !h.endsWith('?')).sort()}`
  for (const fn of tree) {
    if (!Array.isArray(fn) || fn[0] !== 'func' || typeof fn[1] !== 'string' || fn[1].startsWith('$__')) continue
    // (an export's wrapper is its function's)
    const inner = fn[1].replace(/\$exp$/, ''), name = userName(inner) ?? listed(inner)
    if (own(inner)) continue
    const calls = dynamicLoopCalls(fn)
    if (!Object.keys(calls).length) continue
    if (explained.has(name) || explained.has(listed(inner))) { answered++; told.add(telling(listed(inner), calls)) }
    else rows[name] = Object.fromEntries(Object.entries(calls).sort())
  }
  for (const name in rows) if (/\$s\d+$/.test(name) && told.has(telling(name, rows[name]))) { answered++; delete rows[name] }
  return { rows, answered }
}
/** The rows a loop of which calls a helper each round, under no test's arm: `fn: helpers`. */
export const eachRound = (rows) => Object.entries(rows).flatMap(([fn, calls]) => { const h = Object.keys(calls).filter(k => !k.endsWith('?')); return h.length ? [`${fn}: ${h.join(', ')}`] : [] })
