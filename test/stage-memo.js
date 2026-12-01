// A runtime function's result of the function stage is kept from compile to compile
// (src/optimize/stage-memo.js).
//
// What must hold: a program's bytes are the same whether its compile took kept results or made
// every function afresh, whatever was compiled before it in the process; the keeper does take
// (it is no dead code); and a function whose stage would answer otherwise in this compile is
// made again, not taken. Under JZ_DEBUG_INVARIANTS each taken result is also made again and
// compared by the keeper itself, so this file there is a second check of the first claim.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { onKernel } from './_matrix.js'
import { compile } from './util.js'
import watr from 'watr/optimize'
import { stageMemo, stageMemoCount, watrKeptCount } from '../src/optimize/stage-memo.js'

// programs that link much of the runtime, each a little otherwise: strings, numbers written out, arrays,
// objects with and without a conversion of their own, a map, typed arrays, an error caught
const PROGRAMS = [
  `export let f = (n) => { let s = ''; for (let i = 0; i < n; i++) s += i + ','; return s.length }`,
  `export let f = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i * 1.5); return a.join('|') }`,
  `export let f = (n) => { const o = { x: n, y: 'a' + n }; return JSON.stringify(o).length + String(o.x).length }`,
  `export let f = (n) => { const m = new Map(); for (let i = 0; i < n; i++) m.set('k' + i, i); return m.get('k1') + m.size }`,
  `export let f = (n) => { const o = { valueOf() { return n * 2 } }; return o + 1 + ('' + (n / 3)) .length }`,
  `export let f = (n) => { const t = new Float64Array(n + 1); for (let i = 0; i < n; i++) t[i] = i / 7; return t.join(',').length }`,
  `export let f = (n) => { try { if (n > 3) throw new Error('past ' + n); return 1 } catch (e) { return e.message.length } }`,
  `export let f = (n) => { const a = [3, 1, 2].map(x => x * n).sort((p, q) => p - q); return a.indexOf(n) + a.toString().length }`,
  `class P { constructor(x) { this.x = x } norm() { return Math.sqrt(this.x * this.x) } }
   export let f = (n) => { const ps = []; for (let i = 0; i < n; i++) ps.push(new P(i - 2)); let s = 0; for (const p of ps) s += p.norm(); return '' + s }`,
  `export let f = (n) => { const s = 'the quick brown fox'.split(' '); return s.map(w => w.toUpperCase() + n).join('-') }`,
]

test('stage memo: a program compiles to the same bytes with kept results as with none', { skip: onKernel() }, () => {
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
  for (const optimize of [2, 3, 'speed', 'size']) {
    // each program made afresh, then all of them twice over in a process that has seen the others
    const fresh = PROGRAMS.map(src => compile(src, { optimize: { level: optimize, stageMemo: false } }))
    const text = PROGRAMS.map(src => compile(src, { optimize: { level: optimize, stageMemo: false }, wat: true }))
    const before = { ...stageMemoCount() }
    for (const round of [1, 2]) PROGRAMS.forEach((src, i) => {
      ok(same(compile(src, { optimize }), fresh[i]), `level ${optimize}, round ${round}, program ${i}: the bytes of a compile that keeps nothing`)
      // (the text too: no name of a kept function is another compile's)
      ok(compile(src, { optimize, wat: true }) === text[i], `level ${optimize}, round ${round}, program ${i}: and its text`)
    })
    const now = stageMemoCount()
    ok(now.taken - before.taken > 200, `level ${optimize}: ${now.taken - before.taken} kept results taken over forty compiles`)
  }
})

// watr keeps its own runs of the same functions (its `kept` option, in the release after 5.13.8: an installed watr
// without it takes the option for nothing, and the test is skipped). The bytes and the text are the test above's,
// which turns both keepers off with the one flag; here, that watr does take, and keeps the runtime's functions alone.
const watrKeeps = (() => { const m = new Map(); watr('(module (func $f (result i32) (i32.const 1)))', { kept: m }); return m.has('') })()
test('stage memo: watr takes its kept runs of the runtime\'s functions', { skip: onKernel() || !watrKeeps }, () => {
  for (const src of PROGRAMS) compile(src, { optimize: 2 })
  const [, taken, made] = watrKeptCount()
  for (const src of PROGRAMS) compile(src, { optimize: 2 })
  const now = watrKeptCount()
  ok(now[1] - taken > 2000, `${now[1] - taken} runs taken over ten compiles`)
  // (a program's own functions are not kept: compiled again, it makes nothing the store did not have)
  is(now[2], made, 'none made for programs compiled before')
  compile(PROGRAMS[0].replace('i + \',\'', 'i + \';\''), { optimize: 2 })
  ok(watrKeptCount()[2] - made < 60, `${watrKeptCount()[2] - made} made for a program whose own function is another`)
})

// The keeper on its own: a function run once, taken after; made again where a fact it read answers otherwise;
// nothing kept of one whose stage walked a table or spoke.
test('stage memo: a result is taken where every read answers as it did, and made again where one does not', { skip: onKernel() }, () => {
  const cfg = { level: 2, deep: false, tail: 1 }, keep = stageMemo(cfg, false)
  ok(keep, 'a keeper for a compile that outlives its phases')
  is(stageMemo(cfg, true), null, 'none where a compile keeps nothing past itself')
  is(stageMemo({ ...cfg, stageMemo: false }, false), null, 'none with the flag off')
  is(stageMemo(null, false), null, 'none without flags to read')
  // (a name no runtime function has: the table is the process's)
  const fn = () => ['func', '$stage_memo_test', ['param', '$x', 'i32'], ['result', 'i32'], ['i32.add', ['local.get', '$x'], ['i32.const', 1]]]
  // (the results the keeper has made and kept, and those it has taken, since `from`: armed it makes each taken one again
  // to compare, so the stage's own runs are no count)
  const count = stageMemoCount(), from = { ...count }, made = () => count.kept - from.kept, taken = () => count.taken - from.taken
  // a stage that reads one flag and one answer of the effects, and writes its result into the function
  const stage = (f, facts) => { f[4] = ['i32.const', (facts.hasBigint ? 100 : 0) + (facts.effects.writes('$g') ? 10 : 0)] }
  const facts = (big, writes) => ({ hasBigint: big, effects: { writes: (name) => name === '$g' && writes }, vectorized: new Set(), warn: null, loopVerdicts: null })
  const out = (big, writes) => { const f = fn(); keep(f, facts(big, writes), stage); return f[4][1] }
  is([out(false, false), made(), taken()], [0, 1, 0], 'made the first time')
  is([out(false, false), made(), taken()], [0, 1, 1], 'taken the second')
  is([out(true, false), made(), taken()], [100, 2, 1], 'a flag that answers otherwise: made again')
  is([out(false, true), made(), taken()], [10, 3, 1], 'an answer of the effects that differs: made again')
  is([out(true, false), out(false, true), out(false, false), made(), taken()], [100, 10, 0, 3, 4], 'each way kept beside the others')
  const other = ['func', '$stage_memo_test', ['param', '$x', 'i32'], ['result', 'i32'], ['i32.sub', ['local.get', '$x'], ['i32.const', 1]]]
  keep(other, facts(false, false), stage)
  is(made(), 4, 'another text is another function')
  const marked = fn(); marked[4].mem = 7
  keep(marked, facts(false, false), stage)
  is(made(), 5, 'and so is one whose node carries a mark')
  // the level's flags are read like the facts: one the stage asked that differs makes the function again, one it
  // never asked does not
  const flagged = (f, fx, flags) => { f[4] = ['i32.const', flags.deep ? 7 : 3] }
  const under = (flags) => { const f = ['func', '$stage_memo_flags', ['nop'], ['nop'], ['nop']]; stageMemo(flags, false)(f, facts(false, false), flagged); return f[4][1] }
  const m0 = made(), t0 = taken()
  is([under({ deep: false, tail: 1 }), under({ deep: false, tail: 2 }), made() - m0, taken() - t0], [3, 3, 1, 1], 'a flag the stage did not ask: the kept result')
  is([under({ deep: true, tail: 1 }), made() - m0, taken() - t0], [7, 2, 1], 'one it asked: made again')
  from.kept += 2; from.taken += 1
  // what cannot be asked again keeps nothing: a walk over a table, a pass that spoke
  const open = () => count.open - from.open
  const walker = (f, fx) => { for (const n of fx.names) f.push(['nop']) }
  for (let k = 0; k < 2; k++) keep(['func', '$w'], { ...facts(false, false), names: new Set(['a']) }, walker)
  is([open(), made()], [2, 5], 'a walk over a table: nothing kept, run each time')
  const speaker = (f, fx) => { fx.warn('x') }
  for (let k = 0; k < 2; k++) keep(['func', '$s'], { ...facts(false, false), warn: () => {} }, speaker)
  is([open(), made()], [4, 5], 'a pass that spoke: the same')
  // a lifted function's name is handed back each time its result is taken
  const lifter = (f, fx) => { fx.vectorized.add(f[1]); f.push(['nop']) }
  const a = facts(false, false), b = facts(false, false)
  keep(['func', '$v'], a, lifter); keep(['func', '$v'], b, lifter)
  is([a.vectorized.has('$v'), b.vectorized.has('$v')], [true, true], 'the name of a lifted function, made or taken')
  // the copy handed out is the taker's own: changing it changes no later one
  const first = fn(); keep(first, facts(false, false), stage); first[4][1] = 999
  is(out(false, false), 0, 'a taken result is a copy')
})

// Armed, the keeper makes each taken result again: a stage that reads the compile past its facts fails by name.
test('stage memo: armed, a stage that reads past the facts is caught', { skip: onKernel() || process.env.JZ_DEBUG_INVARIANTS !== '1' }, () => {
  const keep = stageMemo({ level: 2 }, false)
  let hidden = 1
  const stage = (f) => { f[4] = ['i32.const', hidden] }
  const fn = () => ['func', '$h', ['param', '$x', 'i32'], ['result', 'i32'], ['nop']]
  const facts = () => ({ vectorized: new Set(), warn: null, loopVerdicts: null })
  keep(fn(), facts(), stage)
  keep(fn(), facts(), stage)
  hidden = 2
  throws(() => keep(fn(), facts(), stage), /stage memo.*\$h.*past its facts/)
})
