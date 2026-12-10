// A population of observable evaluation: programs in which every operand whose evaluation may run
// code does run it and says so, each answering what Node answers. A compiler that drops an
// evaluation it took for inert, runs it twice, or moves it across another (a field the callee
// never reads, a loop bound hoisted, a subexpression written twice and computed once, a conversion
// reordered) changes the log, and the answer with it. The purity audit found two such admissions by
// reading the code (plan/lanes.js: a literal's unread field with a getter dropped, a `valueOf` an
// argument ran reordered); this is the gate for the class.
//
// Observers, a program's own: a getter that appends to the program's log and counts (`G.v`, `G.w`),
// an object whose `valueOf` does (`N`), one whose `toString` does (`S`), a function that logs its
// name and argument (`F(x)`), an accessor pair (`W.v`: the setter and the getter log), and an
// array-like whose `length` is a getter (`AL`). Positions: both operands of arithmetic, bitwise and
// shift operators, of comparisons (equality with a conversion among them), of `&&`, `||` and `??`
// (the right one runs or not), of a ternary; a template literal's parts; the conversions (unary
// `+`, `-`, `~`, `| 0`, `String`, `Number`); the arguments of a program function the inliner may
// splice, one of them never read; the fields of a literal handed to a function with a loop that
// reads only some (the lanes shape), a field a getter among them; array elements and an index; a
// loop's bound and step; an operand a loop-invariant hoist could move; a subexpression written
// twice; a store and a load of the same accessor and of a plain field; a value computed and never
// read; a callee that reads one field of an object of getters. Contexts: straight code, a loop of
// three rounds, and a function called from two sites with a number and with `N`. The answer: the
// log, the count and the values (`f(k)` called with 0 and 2, the log reset at each call): an effect
// dropped, run twice or moved changes it.
//
// A seed's programs share a module (each its own names) and an instance, at levels 2, the default,
// 3 and size, in a worker the test stops at a limit (test/_bounded.js). JZ_EFFECTS_SEEDS=<a>-<b>
// runs those seeds in place of the file's; JZ_EFFECTS_PROGRAM=<seed>:<j> runs program j alone.
import test from 'tst'
import { is } from 'tst/assert.js'
import { oracle } from './util.js'
import { bounded } from './_bounded.js'
import { levels, onKernel } from './_matrix.js'
import { sample, sampled } from './_population.js'

const LEVELS = levels(2, true, 3, 'size')
const LIMIT = 120000
const PROGRAMS = 12

// ---- the grammar -----------------------------------------------------------------------------
/** Seed `seed`'s programs: [{ j, text }], `f_j(k)` each. */
const generate = (seed, count) => {
  let state = (seed * 40503 + 17) >>> 0 || 1
  const rnd = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296 }
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1))
  const one = (j) => {
    const n = (name) => `${name}_${j}`
    const L = n('L'), C = n('C'), note = n('note'), G = n('G'), N = n('N'), S = n('S'), F = n('F'), W = n('W'), AL = n('AL'), H = n('H'), P = n('P'), Q = n('Q')
    // a numeric operand that runs code where it is evaluated or converted, or a plain one (`v` a context's own: the round, the parameter)
    const num = (v) => pick([`${G}.v`, `${G}.w`, `${F}(${pick(['k', '1', v])})`, N, `${W}.v`, `${AL}.length`, pick(['2', 'k', v])])
    const str = (v) => pick([S, `${G}.v`, `${F}(${pick(['k', v])})`, N, `'s'`])
    const truthy = (v) => pick([`${G}.v`, `(${F}(k) - 1)`, `(k ? ${G}.w : null)`, `(k ? 0 : ${N})`, '0', v])
    const stmt = (v) => pick([
      () => `acc = (acc + (${num(v)} ${pick(['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>', '**'])} ${num(v)})) % 1000003`,
      () => `acc += (${num(v)} ${pick(['<', '>', '<=', '>=', '==', '!=', '===', '!=='])} ${num(v)}) ? 1 : 2`,
      () => `acc += +(${truthy(v)} ${pick(['&&', '||', '??'])} ${num(v)})`,
      () => `acc += ${truthy(v)} ? ${num(v)} : ${num(v)}`,
      () => `str += \`\${${str(v)}}:\${${str(v)}}\``,
      () => pick([`acc += +${N}`, `acc += -(${num(v)})`, `acc += ~(${num(v)})`, `acc += (${num(v)}) | 0`, `str += String(${str(v)})`, `acc += Number(${num(v)})`]),
      () => `acc += ${H}${int(0, 2)}(${num(v)}, ${num(v)})`,
      () => `acc += ${P}${int(0, 2)}({ a: ${num(v)}, b: ${num(v)} })`,
      () => `acc += ${P}${int(0, 2)}({ a: ${num(v)}, get b() { ${note}('B'); return 4 } })`,
      () => `acc += [${num(v)}, ${num(v)}][${pick(['0', '1', `${F}(k) & 1`])}]`,
      () => `{ const arr = [0, 0]; arr[${F}(${pick(['k', v])}) & 1] = ${num(v)}; acc += arr[0] * 3 + arr[1] }`,
      () => `for (let i = 0; i < ${pick([`${G}.v`, `${AL}.length`, '3'])}; i += ${pick(['1', `${F}(0)`])}) acc += i`,
      () => `{ const x = ${num(v)}; acc += x + ${num(v)} }`,
      () => { const e = num(v); return `acc += ${e} + ${e}` },
      () => `${W}.v = ${num(v)}; acc += ${W}.v`,
      () => `{ const p = { x: 0 }; p.x = ${num(v)}; acc += p.x + p.x }`,
      () => pick([`{ const u = ${num(v)} }`, `${num(v)}`, `void ${num(v)}`]),
      () => `acc += ${Q}(${G})`,
    ])()
    // a context: straight, a loop of three rounds, or a function called from two sites
    const block = (v, m) => Array.from({ length: m }, () => stmt(v))
    const ctxs = Array.from({ length: int(2, 4) }, () => pick(['straight', 'straight', 'loop', 'site']))
    const site = ctxs.includes('site') ? block('p', int(1, 3)) : []
    const body = ctxs.map(c => c === 'loop' ? `for (let r = 0; r < 3; r++) { ${block('r', int(1, 2)).join('; ')} }`
      : c === 'site' ? `acc += ${n('site')}(2, k) + ${n('site')}(${N}, k)` : block('k', 1)[0])
    return { j, text: programOf(j, body, site) }
  }
  return Array.from({ length: count }, (_, j) => one(j))
}

/** Program `j`'s text: its observers, its functions, `site` (a function called from two sites, if any
 *  statements) and `f(k)` running `body`, resetting the log as it is entered. */
const programOf = (j, body, site = []) => {
  const n = (name) => `${name}_${j}`
  const L = n('L'), C = n('C'), note = n('note'), G = n('G'), N = n('N'), S = n('S'), F = n('F'), W = n('W'), AL = n('AL'), H = n('H'), P = n('P'), Q = n('Q')
  return [
      `let ${L} = '', ${C} = 0`,
      `const ${note} = (t) => { ${L} += t; ${C}++; return 0 }`,
      `const ${G} = { get v() { ${note}('g'); return 3 }, get w() { ${note}('h'); return 4 } }`,
      `const ${N} = { valueOf() { ${note}('v'); return 5 } }`,
      `const ${S} = { toString() { ${note}('t'); return 'q' } }`,
      `const ${F} = (x) => { ${note}('f' + x); return x + 1 }`,
      `const ${W} = { set v(x) { ${note}('s' + x) }, get v() { ${note}('r'); return 7 } }`,
      `const ${AL} = { get length() { ${note}('L'); return 3 } }`,
      // a program function the inliner may splice: both arguments read, the second never, neither
      `const ${H}0 = (x, y) => x - y`, `const ${H}1 = (x, y) => x`, `const ${H}2 = (x, y) => 1`,
      // a callee with a loop handed a literal: reading a, a and b, or nothing
      `const ${P}0 = (q) => { let s = 0; for (let i = 0; i < 3; i++) s += q.a * i; return s }`,
      `const ${P}1 = (q) => { let s = 0; for (let i = 0; i < 3; i++) s += q.a + q.b; return s }`,
      `const ${P}2 = (q) => { let s = 0; for (let i = 0; i < 3; i++) s += i; return s }`,
      `const ${Q} = (o) => o.v * 2`,
      ...(site.length ? [`const ${n('site')} = (p, k) => { let acc = 0, str = ''; ${site.join('; ')}; return acc + str.length }`] : []),
      `export const ${n('f')} = (k) => { ${L} = ''; ${C} = 0; let acc = 0, str = ''; ${body.join('; ')}; return ${L} + '|' + ${C} + '|' + acc + '|' + str }`,
    ].join('\n')
}

// The lanes fault's shape (plan/lanes.js `effectFree`, fixed at eb8ca0e17), as the grammar's literal
// position writes it: a callee with a loop reading `a` of a literal whose `b` runs code. At
// 363f21ed0 both differ at levels 2, the default and 3 (the getter's log `|6` for Node's `g|6`, the
// conversions' `|9` for `vv|9`): the unread field was dropped.
// A numeric operator evaluates both operands before it converts either (ECMA-262 13.15.3): the
// left's valueOf after a getter, a call or a setter on the right, under each operator, and in the
// compound assignments to a binding and to a field. Before emit/dispatch.js evaluatedFirst the left
// converted as it was emitted: `N - G.w` logged `vh` for Node's `hv` at every level.
const NUMERIC = ['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>']
const FIXED = [
  ["a literal's unread field read through a getter, handed to a callee with a loop", (j) => [`acc += P_${j}0({ a: k, b: G_${j}.v }) + P_${j}0({ a: k + 1, b: G_${j}.w })`]],
  ["a literal's unread field converted by valueOf, handed to a callee with a loop", (j) => [`acc += P_${j}0({ a: k, b: N_${j} * 1 }) + P_${j}0({ a: 1, b: N_${j} - 1 })`]],
  ...[['a getter', (j) => `G_${j}.w`], ['a call', (j) => `F_${j}(1)`], ['an assignment through a setter', (j) => `(W_${j}.v = 2)`]].map(([what, right]) =>
    [`each numeric operator converts its left valueOf after ${what} on its right`, (j) => NUMERIC.map(op => `acc = (acc + (N_${j} ${op} ${right(j)})) % 1000003`)]),
  ['each compound assignment converts its target after its right side', (j) => [`{ let z = N_${j}; z -= G_${j}.w; acc += z }`, `{ let z = N_${j}; z <<= F_${j}(1); acc += z }`,
    `{ const o = { v: N_${j} }; o.v *= F_${j}(2); acc += o.v }`, `{ const o = { v: N_${j} }; o.v **= G_${j}.w; acc += o.v }`, `{ const o = { v: N_${j} }; o.v -= (W_${j}.v = 3); acc += o.v }`]],
]

// ---- the run ---------------------------------------------------------------------------------
const ARGS = [0, 2]
const check = (label, progs) => {
  if (onKernel()) return
  const src = progs.map(p => p.text).join('\n')
  const calls = progs.flatMap(p => ARGS.map(a => [`f_${p.j}`, [a], p]))
  const node = oracle(src)
  const want = calls.map(([name, args]) => { try { return String(node[name](...args)) } catch (e) { return `throws: ${e?.constructor?.name}` } })
  const bad = []
  for (const optimize of LEVELS) {
    const out = bounded({ src, optimize, runs: [calls.map(([name, args]) => [name, args])] }, LIMIT)
    if (out.hung) { bad.push(`no answer in ${LIMIT / 1000} s at ${JSON.stringify(optimize)}, program ${calls[out.hung[1]][2].j}`); continue }
    out.results[0].forEach((got, k) => {
      const [name, args, p] = calls[k]
      if (got.startsWith('throws') && want[k].startsWith('throws')) return
      if (got !== want[k]) bad.push(`${label}, program ${p.j} at ${JSON.stringify(optimize)}: ${name}(${args}) ${got} for Node's ${want[k]}\n${p.text}`)
    })
  }
  is(bad.length, 0, `${label}: ${progs.length} programs, ${calls.length} calls at ${LEVELS.length} levels${bad.length ? `, ${bad.length} differing from Node's; the first:\n` + bad.slice(0, 3).join('\n') : ''}`)
}

const ONE = process.env.JZ_EFFECTS_PROGRAM?.match(/^(\d+):(\d+)$/)
const RANGE = process.env.JZ_EFFECTS_SEEDS?.match(/^(\d+)-(\d+)$/)
const SEEDS = RANGE ? Array.from({ length: Math.max(0, RANGE[2] - RANGE[1] + 1) }, (_, i) => Number(RANGE[1]) + i) : [1, 2, 3, 4, 5, 6]
if (ONE) test(`effects population: seed ${ONE[1]}, program ${ONE[2]} alone`, () => check(`seed ${ONE[1]} program ${ONE[2]}`, [generate(Number(ONE[1]), Number(ONE[2]) + 1)[Number(ONE[2])]]))
else {
  if (!RANGE) for (const [name, body] of FIXED) test(`effects population: ${name}`, () => check(name, [{ j: 0, text: programOf(0, body(0)) }]))
  for (const seed of SEEDS)
    test(sampled(`effects population: seed ${seed}, ${PROGRAMS} programs whose every evaluation is observed, against Node`),
      () => check(`seed ${seed}`, sample(generate(seed, PROGRAMS), `seed ${seed}`)))
}

export { generate, check, programOf, FIXED }
