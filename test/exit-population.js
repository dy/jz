// A population of values leaving a loop, each program answering what Node answers at every
// level (.work/architecture.md, phase 13: "a value leaving a loop (returned, thrown, stored) by
// every kind and every exit"). A round makes a value beside something else (a temporary it drops,
// an integer sum, a float sum, a sum of what a call answers), so a level releases, widens or
// copies the loop as it would any; at the round `k` the value leaves: returned from inside the
// loop, or from inside two; carried out by a `break`, a labelled one, or as the last round's;
// thrown to a handler in the round, around the loop, in the caller, or to the host; stored into a
// module binding, an array's element, an object's field, a parameter's array, a name a closure
// writes; returned through a `finally` that allocates. The caller allocates again and then reads
// the value: one whose memory went with its round reads as something else. The value is made
// each round, or only where it leaves.
//
// The kinds: Numbers (an integer, a fraction, -0, NaN, one past 2^32), strings built and static, a
// Boolean, null, undefined, an object, an array, a typed array, an Error, a closure over the
// counter, a Map, a BigInt, an object of objects. The loops: `for` up and down, `while`,
// `do…while`, `for…of`.
//
// Every kind meets every exit, and every loop every exit, the other axes rotating. Where the loop
// is the export's own, the value or what is thrown is the host's as it leaves, read by the layouts
// the module names for it: there every kind the module holds by a pointer meets both exits, every
// company and both places of making, and an Error and an object every loop too. (An Error made in
// a loop that sums integers reached the host as a BigInt at levels 2, 3 and 'speed' until
// d10d0ea7d: with that fix out, cells of this population differ.)
import test from 'tst'
import { population, sampled } from './_population.js'

const CONFIGS = [0, 1, 2, 3, 'size', 'speed']

// [name, the value a round makes (of `i`, `k`), what the caller reads of it (of `v`, `k`), held by a pointer]
const KINDS = [
  ['integer', 'i * 3 + 1', "'' + v"],
  ['fraction', 'i + 0.5', "'' + v"],
  ['negative zero', 'i === k ? -0 : i', "(v === 0 && 1 / v < 0 ? '-0' : '' + v)"],
  ['NaN', 'i === k ? NaN : i', "'' + v"],
  ['past 2^32', '2 ** 40 + i', "'' + v"],
  ['built string', "'s' + i", 'v.length + v', true],
  ['static string', "(i % 2 ? 'odd' : 'even')", 'v'],
  ['Boolean', 'i % 2 === 0', "(v ? 'T' : 'F')"],
  ['null', 'i === k ? null : i', "(v === null ? 'null' : '' + v)"],
  ['undefined', 'i === k ? undefined : i', "'' + v"],
  ['object', "{ x: i, s: 'o' + i }", 'v.x + v.s', true],
  ['array', "[i, i + 1, 't' + i]", "v.length + ':' + v[0] + v[2]", true],
  ['typed array', 'new Float64Array([i, i * 2, 0.5])', "v.length + ':' + v[1] + v[2]", true],
  ['Error', "new Error('e' + i)", 'v.message', true],
  ['closure', '((m) => i * m + 1)', "'' + v(3)", true],
  ['Map', "new Map([[i, 'm' + i]])", "v.size + ':' + v.get(k)", true],
  ['BigInt', 'BigInt(i) * 3n', "'' + v", true],
  ['nested object', "{ p: { q: [i, 'n' + i] } }", 'v.p.q[1] + v.p.q.length', true],
]
const kind = (name) => KINDS.find(k => k[0] === name)

// [name, the loop around a round's statements]
const LOOPS = [
  ['for up', B => `for (let i = 0; i < n; i++) { ${B} }`],
  ['while', B => `{ let i = 0; while (i < n) { ${B}; i++ } }`],
  ['do while', B => `{ let i = 0; do { ${B}; i++ } while (i < n) }`],
  ['for of', B => `for (const i of IDX) { if (i >= n) break; ${B} }`],
  ['for down', B => `for (let i = n - 1; i >= 0; i--) { ${B} }`],
]

// What a round does beside its value: [name, the statement]
const BESIDE = [
  ['a temporary dropped', 'churn(i)'],
  ['an integer sum', 'sum += i * 2'],
  ['a float sum', 'sum += i * 0.25'],
  ['a sum of calls', 'sum += churn(i)'],
]

// How the value leaves. `at`: the statement that takes it, at the round `cond` names (`every`: at
// each round); `wrap`: around the round's statements; `around`: around the loop; `pre` and `post`:
// before and after it in the function that holds it; `take`: how the caller reads the value;
// `own`: the loop is the export's.
const CALL = 'const v = inner(n, k)'
const EXITS = [
  { name: 'returned', at: 'return v' },
  { name: 'returned from two loops', at: 'return v', cond: 'i === k && j === 1', around: L => `for (let j = 0; j < 2; j++) ${L}` },
  { name: 'carried by a break', pre: 'let out', at: 'out = v; break', post: 'return out' },
  { name: 'carried by a labelled break', pre: 'let out', at: 'out = v; break outer', around: L => `outer: for (let j = 0; j < 2; j++) ${L}`, post: 'return out' },
  { name: 'the last round\'s', pre: 'let out', every: 'out = v', post: 'return out' },
  { name: 'thrown to the round\'s handler', pre: 'let out', at: 'throw v', wrap: R => `try { ${R} } catch (e) { out = e; break }`, post: 'return out' },
  { name: 'thrown to a handler around the loop', at: 'throw v', around: L => `try { ${L} } catch (e) { return e }` },
  { name: 'thrown to the caller', at: 'throw v', take: 'let v; try { inner(n, k) } catch (e) { v = e }' },
  { name: 'thrown to the host', at: 'throw v' },
  { name: 'stored in a module binding', pre: 'held = undefined', at: 'held = v', take: 'inner(n, k); const v = held' },
  { name: 'pushed onto a module array', pre: 'acc.length = 0', at: 'acc.push(v)', take: 'inner(n, k); const v = acc[0]' },
  { name: 'stored in a field', pre: 'box.v = undefined', at: 'box.v = v', take: 'inner(n, k); const v = box.v' },
  { name: 'stored through a parameter', at: 'sink[0] = v', take: 'const into = [undefined]; inner(n, k, into); const v = into[0]' },
  { name: 'written by a closure', pre: 'let out; const put = (x) => { out = x }', at: 'put(v)', post: 'return out' },
  { name: 'returned through a finally', at: 'return v', wrap: R => `try { ${R} } finally { churn(i + 1) }` },
  { name: 'returned to the host', at: 'return v', own: true },
  { name: 'thrown from the export to the host', at: 'throw v', own: true },
]

const ARGS = [[5, 2], [5, 0], [5, 4], [3, 7], [0, 0], [6, 3], [1, 0]]
const P = []
// (`late`: the value is made only where it leaves)
const prog = ([kn, make, read], [ln, loop], [bn, beside], x, late) => {
  const round = x.every ? `const v = ${make}; ${beside}; ${x.every}`
    : late ? `${beside}; if (${x.cond ?? 'i === k'}) { const v = ${make}; ${x.at} }`
    : `const v = ${make}; ${beside}; if (${x.cond ?? 'i === k'}) { ${x.at} }`
  const run = (x.around ?? (L => L))(loop(x.wrap ? x.wrap(round) : round))
  P.push({
    name: `${kn}, ${x.name}, ${ln}, beside ${bn}${late && !x.every ? ', made where it leaves' : ''}`, args: ARGS,
    src: `let held = undefined, tally = 0
const acc = [], box = { v: undefined }, IDX = [0, 1, 2, 3, 4, 5, 6, 7]
const churn = (i) => { const t = [i, i + 1, 'c' + i]; return t.length }
${x.own ? `export let f = (n, k) => { let sum = 0; ${run}; return 'none' + sum }`
    : `const inner = (n, k, sink) => { let sum = 0; ${x.pre ?? ''}; ${run}; tally = sum; ${x.post ?? 'return undefined'} }
export let f = (n, k) => { ${x.take ?? CALL}; churn(k); churn(k + 1); return (v === undefined ? 'none' : ${read}) + '/' + tally }`}`,
  })
}
EXITS.forEach((x, e) => {
  KINDS.forEach((k, c) => prog(k, LOOPS[(c + e) % LOOPS.length], BESIDE[(c + 2 * e) % BESIDE.length], x, (c + e) % 2 === 1))
  LOOPS.forEach((l, j) => prog(KINDS[(j * 7 + e * 3 + 5) % KINDS.length], l, BESIDE[(j + e) % BESIDE.length], x, (j + e) % 2 === 0))
})
// the host's side: what a module holds by a pointer, every company, both places of making
EXITS.filter(x => x.own).forEach((x, e) => {
  KINDS.filter(k => k[3]).forEach((k, c) => BESIDE.forEach((b, j) => [false, true].forEach(late => prog(k, LOOPS[(c + j + e) % LOOPS.length], b, x, late))))
  for (const k of [kind('Error'), kind('object')]) LOOPS.forEach(l => BESIDE.forEach(b => [false, true].forEach(late => prog(k, l, b, x, late))))
})

test(sampled(`exit population: ${P.length} loops a value leaves, ${CONFIGS.length} configurations`), () =>
  population('exit', P, { configs: CONFIGS, own: ['inner', 'held', 'tally', 'acc', 'box', 'churn', 'IDX'], chunk: 45 }))
