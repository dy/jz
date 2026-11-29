// The silent cliff's gate: where a loop of a program leaves the static path, an advisory says so.
//
// A loop is on the static path while its code is what the compiler proved: loads, stores and
// arithmetic. It leaves it where it calls a helper that asks at run time what the compiler did
// not know: a property read off a value of no known shape (`__dyn_get…`), an element of a value
// of no known kind (`__typed_idx…`), a conversion of one (`__to_num`), a comparison of two
// (`__cmp`), a call on what may be the host's (`__ext_…`). Nothing in the program's text shows
// it. A call that runs each round costs ten times the load it stands for; one under a test's arm
// is, most often, the other side of a fast path written inline ahead of it (the value is a
// Number, the receiver an array), and its loop pays the test each round and the call where the
// test fails. The advisories are the compiler's word for it (`deopt-…`, `shape-lost`,
// `array-open`, `class-generic`, with the function they stand in); this gate holds that no loop
// pays one in silence.
//
// The corpus is the bench cases (bench/<case>/<case>.js), each compiled at 'speed' as the bench
// builds it, the module read before watr inlines its functions into one another, so a function
// of the module is a function of the program. A row is a function of a case whose loops call a
// dynamic helper while no advisory names the function: test/silent-cliffs.json lists each row's
// helpers and how many calls, a helper called under an arm of a test inside its loop written
// with a `?` (`to_num?`), one no test stands before as it is. A row or a helper the listing does
// not hold fails, and so does a count above its listing: a silent cliff added. A count below it,
// or a row gone, fails too,
// until the listing is rewritten (`node test/silent-cliffs.js --update`): the listing only
// shrinks, and each row left is a named gap.
//
// What it does not hold yet, said straight: an advisory answers for its whole function, not for
// the call's own line (the module keeps no position of a call); a loop is any `loop` of the
// module, a harness's among them; memory's helpers (an allocation in a loop, `heap-loop`) are no
// part of it; and the corpus is the bench's alone, not the held-out analogs or the data forms.
// The table is the JS host's: under wasi the tests return.
import test from 'tst'
import { ok, is } from 'tst/assert.js'
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'
import parseWat from 'watr/parse'
import { onWasi } from './_matrix.js'
import { compileJzAt } from '../bench/_lib/compile.js'
import { compileInternal } from '../src/compiler.js'
import { userName } from '../src/ctx.js'
import jzify from '../jzify/index.js'

const KNOWN = join(import.meta.dirname, 'silent-cliffs.json')
const BENCH = join(import.meta.dirname, '..', 'bench')
// The helpers that ask at run time what a value is: reads, writes and tests of a property by a
// key or off a shape the compiler does not know; an element of a value of no known kind, or of
// a typed array of no known width; a conversion, a comparison or a truth test of a value of no
// known kind; an operation on what may be the host's object.
const DYNAMIC = /^\$__(?:dyn_|ext_|typed_idx|typed_get_idx|typed_set_idx|to_num|to_str|cmp$|eq$|is_truthy|is_str_key|key_eq|arr_prop)/
// The advisories that name such a place.
const EXPLAINS = /^(?:deopt-|shape-lost$|array-open$|class-generic$)/
// A function of the module by the name an advisory gives it: the program's own (`f`, `P.get`),
// or, for one the compiler named (a closure, a dispatcher), its name in the module, the
// compiler's private mark written `~`.
const listed = (name) => name.replace(/^\$/, '').replace(/[\uE000-\uF8FF]/g, '~')

/** A case's functions whose loops call a dynamic helper with no advisory on the function, { fn: { helper: calls } }, and how many more an advisory answers for. */
const silentOf = (id) => {
  // (the session's own sink: an advisory in a closure keeps the closure's name there, which the public callback drops)
  const sink = { entries: [] }
  const text = compileJzAt({ id, js: join(BENCH, id, `${id}.js`) }, { level: 'speed', watr: false },
    (code, opts) => compileInternal(code, { ...opts, wat: true, warnings: sink }, jzify))
  const explained = new Set(sink.entries.filter(w => EXPLAINS.test(w.code) && w.fn != null).map(w => listed(String(w.fn))))
  const rows = {}
  let answered = 0
  for (const fn of parseWat(String(text))) {
    if (!Array.isArray(fn) || fn[0] !== 'func' || typeof fn[1] !== 'string' || fn[1].startsWith('$__')) continue
    // (an export's wrapper is its function's)
    const inner = fn[1].replace(/\$exp$/, ''), name = userName(inner) ?? listed(inner)
    const calls = {}
    // (`arm`: an arm of a test stands between the innermost loop and the node)
    const walk = (n, inLoop, arm) => {
      if (!Array.isArray(n)) return
      if (inLoop && (n[0] === 'call' || n[0] === 'return_call') && typeof n[1] === 'string' && DYNAMIC.test(n[1])) {
        const helper = n[1].slice(3) + (arm ? '?' : '')
        calls[helper] = (calls[helper] || 0) + 1
      }
      const loop = n[0] === 'loop'
      for (let i = 1; i < n.length; i++) walk(n[i], inLoop || loop, !loop && (arm || inLoop && (n[0] === 'then' || n[0] === 'else')))
    }
    walk(fn, false, false)
    if (!Object.keys(calls).length) continue
    if (explained.has(name) || explained.has(listed(inner))) answered++
    else rows[name] = Object.fromEntries(Object.entries(calls).sort())
  }
  return { rows, answered }
}
const cases = () => readdirSync(BENCH).sort().filter(id => id !== 'jz' && existsSync(join(BENCH, id, `${id}.js`)))
const measure = () => {
  const out = {}
  let answered = 0
  for (const id of cases()) { const m = silentOf(id); answered += m.answered; for (const [fn, calls] of Object.entries(m.rows)) out[`${id}/${fn}`] = calls }
  return { rows: out, answered }
}

if (process.argv.includes('--update')) {
  const { rows, answered } = measure()
  writeFileSync(KNOWN, JSON.stringify(rows, null, 1) + '\n')
  const count = (guarded) => Object.values(rows).reduce((s, c) => s + Object.entries(c).reduce((a, [h, n]) => a + (h.endsWith('?') === guarded ? n : 0), 0), 0)
  const each = Object.values(rows).filter(c => Object.keys(c).some(h => !h.endsWith('?'))).length
  console.log(`silent-cliffs.json: ${Object.keys(rows).length} functions, ${count(false)} calls each round (in ${each} of them) and ${count(true)} under an arm of a test; an advisory answers for ${answered} more functions`)
} else test('silent cliffs: no loop of the bench corpus calls a dynamic helper the listing does not hold', () => {
  if (onWasi()) return
  const known = JSON.parse(readFileSync(KNOWN, 'utf8')), now = measure().rows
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
