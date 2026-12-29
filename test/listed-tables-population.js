// A population of tables listed in rounds: a dictionary made, or standing, where a loop, a call or a callback gives its
// memory back, its keys listed there, each program answering what Node answers.
//
// `for (k in d)` keeps the list of keys it made, by the table's address and size (module/core.js `__hash_keys_ro`), and
// reads it back while the caches' epoch stands. What gives memory back gives the list back: a call's frame, a reset and a
// compaction moved the epoch, a round's restore and a round's release by the escape flag did not. The next round's table,
// at the same address, was answered with the freed list, and a table older than the loop with whatever the round had
// written over its own: `for (r …) { const t = []; for (…) t.push({ a: i }); for (const k in d) s += d[k] }` read 24 for
// 48 at every optimized level of 1.0.3 and 1.0.4.
import test from 'tst'
import { population, sampled } from './_population.js'

const FILL = "for (let i = 0; i < n; i++) d['k' + (i + r * n)] = i + 1;", MK = `const mk = (r, n) => { const d = {}; ${FILL} return d }\n`
// [what stands beside `f`, the statements that make `d` of the round `r`]
const MADE = {
  'filled there': ['', `const d = {}; ${FILL}`], 'counted there': ['', "const d = {}; for (let i = 0; i < n; i++) d['k' + (i + r * n)] = (d['k' + (i + r * n)] | 0) + i + 1;"],
  'filled under a name': ['', `let d; d = {}; ${FILL}`], 'made by a call': [MK, 'const d = mk(r, n);'], 'a copy': [MK, 'const d = { ...mk(r, n) };'],
  'of pairs': ['', "const ps = []; for (let i = 0; i < n; i++) ps.push(['k' + (i + r * n), i + 1]); const d = Object.fromEntries(ps);"],
  'parsed': ['', `let t = ''; for (let i = 0; i < n; i++) t += (i ? ',' : '') + '"k' + (i + r * n) + '":' + (i + 1); const d = JSON.parse('{' + t + '}');`],
  'one key taken': ['', `const d = {}; ${FILL} delete d['k' + r * n];`],
}
const LISTED = {
  'its members': 'for (const k in d) s += d[k];', 'its keys': 'for (const k in d) s += +k.slice(1);', 'twice': 'for (const k in d) s += d[k]; for (const k in d) s += k.length;',
  'by Object.keys': 'for (const k of Object.keys(d)) s += d[k];',
}
const junk = (count) => `const w = []; for (let i = 0; i < ${count}; i++) w.push({ a: i, r });`
const PLACE = {
  'a loop': (b, m, l) => `${b}export let f = (n) => { let s = 0; for (let r = 0; r < 5; r++) { ${m} ${l} } return s }`,
  'a while': (b, m, l) => `${b}export let f = (n) => { let s = 0, r = 0; while (r < 5) { ${m} ${l} r++ } return s }`,
  'a call a round': (b, m, l) => `${b}const one = (r, n) => { let s = 0; ${m} ${l} return s }\nexport let f = (n) => { let s = 0; for (let r = 0; r < 5; r++) s += one(r, n); return s + one(9, n) }`,
  'a callback': (b, m, l) => `${b}export let f = (n) => { let s = 0; const R = [0, 1, 2, 3, n]; R.forEach((r) => { ${m} ${l} }); return s }`,
  'a loop that hands one out': (b, m, l) => `${b}let kept = null\nexport let f = (n) => { let s = 0; for (let r = 0; r < 5; r++) { ${m} ${l} if (r === n) kept = d } return s + (kept === null ? 0 : Object.keys(kept).length) }`,
  // (what the rounds make grows, and is written over the list of the round before)
  'rounds after it': (b, m, l) => `${b}export let f = (n) => { let s = 0; const r = 1; ${m} for (let q = 0; q < 6; q++) { ${junk('n * (q + 1)')} ${l} s += w[n - 1].a } return s }`,
  // (past 64 KB of a round, with a store the census flags now and then: released by the escape flag)
  'large rounds': (b, m, l) => `${b}const kept = []\nexport let f = (n) => { let s = 0; for (let r = 0; r < 6; r++) { ${junk('3000 + 500 * r')} ${m} ${l} if (r % 4 === 3) kept.push({ r, n }); s += w[r].a } return s + kept.length }`,
  'large rounds after it': (b, m, l) => `${b}const kept = []\nexport let f = (n) => { let s = 0; const r = 1; ${m} for (let q = 0; q < 6; q++) { ${junk('3000 + 500 * q')} ${l} if (q % 4 === 3) kept.push({ q, n }); s += w[q].a } return s + kept.length }`,
  'a call of large rounds': (b, m, l) => `${b}const kept = []\nconst one = (r, n) => { let s = 0; ${junk('3000 + 500 * r')} ${m} ${l} if (r % 4 === 3) kept.push({ r, n }); return s + w[r].a }\nexport let f = (n) => { let s = 0; for (let r = 0; r < 6; r++) s += one(r, n); return s + one(2, n) + kept.length }`,
}
// An object given members by the calls before: the list of its keys stands with the loop that asked for it, not in the one cache
// the dictionaries share, and the function that lists it may write no epoch and call nothing that does.
const GIVEN = { 'a record': 'const D = { a: 1, b: 2 }', 'an instance': 'class P { constructor(x) { this.a = x; this.b = x + 1 } }\nconst D = new P(3)' }
const BESIDE = {
  'a typed array': 'const w = new Float64Array(n * (r + 1)).fill(r + 0.5); s += w[n - 1];', 'records': `${junk('n * (r + 1)')} s += w[n - 1].a;`,
  'a text': "const w = 'w'.repeat(n * (r + 1)) + r; s += w.length;",
}
const ASKED = { 'its keys': 'for (const k in D) s += k.length * 10;', 'its members': 'for (const k in D) s += k.length + D[k];', 'twice': 'for (const k in D) s += k.length; for (const k in D) s += 3;' }
const ROUND = { 'a loop': b => `for (let r = 0; r < 6; r++) { ${b} }`, 'a callback': b => `[0, 1, 2, 3, 4].forEach((r) => { ${b} });` }
const OBJECTS = Object.entries(GIVEN).flatMap(([given, D]) => Object.entries(BESIDE).flatMap(([made, m]) => Object.entries(ASKED).flatMap(([listed, l]) => Object.entries(ROUND).flatMap(([place, at]) => [`${m} ${l}`, `${l} ${m}`].map((b, i) => ({
  name: `${given} given members, listed ${listed} ${i ? 'ahead of' : 'behind'} ${made} in ${place}`, args: [[2], [3], [40]],
  src: `${D}\nexport let pre = (n) => { D['longer' + n] = n; return n }\nexport let f = (n) => { let s = 0; ${at(b)} return s }`,
}))))))
const ALL = Object.entries(PLACE).flatMap(([place, at]) => Object.entries(MADE).flatMap(([made, [beside, m]]) => Object.entries(LISTED).map(([listed, l]) => ({
  name: `a table ${made}, listed ${listed} in ${place}`, args: [[2], [3], [40]], src: at(beside, m, l),
})))).concat(OBJECTS)

test(sampled('a table listed in a round is listed by its own keys, whatever the rounds before it gave back'), () => {
  population('listed tables', ALL, { configs: ['size', 'speed'], own: ['mk', 'one', 'kept', 'D', 'P'], chunk: 8 })
})
