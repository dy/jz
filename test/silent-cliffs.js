// The silent cliff's gate: where a loop of a program leaves the static path, an advisory says so.
//
// A loop is on the static path while its code is what the compiler proved: loads, stores and
// arithmetic. It leaves it where it calls a helper that asks at run time what the compiler did
// not know: a property read off a value of no known shape (`__dyn_get…`), an element of a value
// of no known kind (`__typed_idx…`), a conversion of one (`__to_num`), a comparison of two
// (`__cmp`), a call on what may be the host's (`__ext_…`). Nothing in the program's text shows
// it, and such a call costs ten times the load it stands for. The compiler says it at the call's
// own line (`deopt-loop`, compile/plan/advise.js adviseDynamicLoops, over the module as it ships;
// `deopt-…` where the emitter has more to say), for a call that runs each round and for one the
// program's own condition stands before. A call under a test the compiler wrote is told apart by
// where the test stands, at the call's own expression: it is the other side of a path written
// inline ahead of it (the value is a Number, the receiver an array). The loop pays the test each
// round and the call where the test fails, and one advisory a loop names the lines of them all.
//
// The corpus is the bench cases (bench/<case>/<case>.js) and the analogs (bench/_analogs: programs
// written here from the public descriptions of the tasks the held-out lane runs, bundled as that
// lane bundles a program, for no step here reads a held-out program), each compiled at 'speed' as
// the bench builds it, its functions read before watr inlines them into one another
// (`inspect.asked`), so a function of the module is a function of the program. test/silent-cliffs.json lists the calls no
// advisory of their own stands at, each a named gap: a row is a function of a case, its helpers and
// how many calls of each, written
//
//   to_num?      under a test the compiler wrote, the other side of an inline path: a kind the
//                inference does not prove, told once a loop;
//   to_num@      each round, its position lost in a pass: told of its function alone;
//   jz:f, to_num a function of the compiler's own modules (an iterator drained, a promise's list),
//                whose code no program can change: told nowhere.
//
// A row or a call the listing does not hold fails, and so does a count above its listing; a count
// below it, or a row gone, fails too, until the listing is rewritten (`node test/silent-cliffs.js
// --update`): it only shrinks.
//
// What it does not hold, said straight: memory's helpers are no part of it (a loop that leaves what
// its rounds make is told by `heap-loop`, test/warnings.js); and the data forms hold that no call
// each round lost its position, with no listing (test/data-forms.js).
// The table is the JS host's: under wasi the tests return.
import test from 'tst'
import { ok, is } from 'tst/assert.js'
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'
import { onWasi } from './_matrix.js'
import { compileJzAt } from '../bench/_lib/compile.js'
import { compileInternal } from '../src/compiler.js'
import jzify from '../jzify/index.js'
import { silentRows } from './_silent.js'

const KNOWN = join(import.meta.dirname, 'silent-cliffs.json')
const BENCH = join(import.meta.dirname, '..', 'bench'), ANALOGS = join(BENCH, '_analogs')
/** The calls of dynamic helpers in the loops of a program that no advisory stands at, { fn: { call: count } }. */
const silentOf = ({ id, js }) => {
  let asked = null
  // (the session's own sink: what an advisory tells of is asked only where one is wired)
  compileJzAt({ id, js }, { level: 'speed', watr: false }, (code, opts) => {
    const { wat, inspect } = compileInternal(code, { ...opts, wat: true, inspect: true, warnings: { entries: [] } }, jzify)
    asked = inspect.asked
    return wat
  })
  return silentRows(asked)
}
const cases = () => readdirSync(BENCH).sort().filter(id => id !== 'jz').map(id => ({ id, js: join(BENCH, id, `${id}.js`) })).filter(c => existsSync(c.js))
const analogs = () => readdirSync(ANALOGS).sort().map(file => ({ id: `_analogs/${file.slice(0, -3)}`, js: join(ANALOGS, file) }))
const measure = () => Object.fromEntries([...cases(), ...analogs()].flatMap(c => Object.entries(silentOf(c)).map(([fn, calls]) => [`${c.id}/${fn}`, calls])))

if (process.argv.includes('--update')) {
  const rows = measure()
  writeFileSync(KNOWN, JSON.stringify(rows, null, 1) + '\n')
  const count = (is) => Object.values(rows).reduce((s, c) => s + Object.entries(c).reduce((a, [h, n]) => a + (is(h) ? n : 0), 0), 0)
  console.log(`silent-cliffs.json: ${Object.keys(rows).length} functions, ${count(h => h.endsWith('?'))} calls on the other side of an inline path, ${count(h => h.endsWith('@'))} told of their function alone, ${count(h => !/[?@]$/.test(h))} each round of the compiler's own modules`)
} else test('silent cliffs: no loop of the bench corpus or the analogs calls a dynamic helper the listing does not hold', () => {
  if (onWasi()) return
  const known = JSON.parse(readFileSync(KNOWN, 'utf8')), now = measure()
  const added = []
  for (const [row, calls] of Object.entries(now)) {
    const was = known[row]
    if (!was) { added.push(`${row} calls ${Object.keys(calls).join(', ')} in a loop, a function the listing does not hold`); continue }
    for (const [helper, n] of Object.entries(calls)) {
      if (was[helper] == null) added.push(`${row} calls ${helper} in a loop, a call the listing does not hold`)
      else if (n > was[helper]) added.push(`${row}: ${n} calls of ${helper} in loops where the listing holds ${was[helper]}`)
    }
  }
  ok(!added.length, `no silent cliff added${added.length ? ` (${added.length}): ${added.slice(0, 8).join('; ')}` : ''}`)
  // (a row that shrank or went: the listing is rewritten, so that it only shrinks)
  is(now, known, 'the listing is the corpus as it stands (node test/silent-cliffs.js --update)')
})
