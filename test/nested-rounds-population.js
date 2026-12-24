// A cursor a nested loop steps (`b[p++]`) rises over a round of the loop around it by the nested loop's rounds times
// its step, and an access under that bound goes unchecked (src/type/canonical-bounds.js nestedTrips). The rounds are the
// distance its counter covers over the least a completed round moves it (minAdvanceBudget): a counter stepped in one arm,
// past a `continue`, a labelled jump or a call that throws moves by nothing on the others, and the loop runs on. Each
// program writes through the cursor into an array of its own, at lengths the rounds pass and lengths they do not, and
// reads the array beside it: a store past the end shows there.
import test from 'tst'
import { ok } from 'tst/assert.js'
import { compile } from './util.js'
import { population, sampled } from './_population.js'

// (`k` counts the rounds: up to `n` of them leave the counter where it is)
const ROUNDS = {
  'if, up': 'let q = 0; while (q < 3) { b[p++] = 7; k++; if (k > n) q++ }',
  'if, down': 'let q = 3; while (q > 0) { b[p++] = 7; k++; if (k > n) q-- }',
  'if, down from a byte': 'let q = s[i] & 3; while (q >= 1) { b[p++] = 7; k++; if (k > n) q -= 1 }',
  'else': 'let q = 0; while (q < 3) { b[p++] = 7; k++; if (k <= n) c[0] = 1; else q++ }',
  'a conditional': 'let q = 0; while (q < 3) { b[p++] = 7; k++; k <= n ? 0 : q++ }',
  '&&': 'let q = 0; while (q < 3) { b[p++] = 7; k++; k > n && q++ }',
  'continue': 'let q = 0; while (q < 3) { b[p++] = 7; k++; if (k <= n) continue; q++ }',
  'continue, down': 'let q = 3; while (q > 0) { b[p++] = 7; k++; if (k <= n) continue; q-- }',
  'a labelled block': 'let q = 0; while (q < 3) { b[p++] = 7; k++; L: { if (k <= n) break L; q++ } }',
  'a labelled loop': 'let q = 0; L: while (q < 3) { b[p++] = 7; k++; for (let z = 0; z < 2; z++) if (k <= n) continue L; q++ }',
  'try': 'let q = 0; while (q < 3) { b[p++] = 7; k++; try { g(k, n); q++ } catch (e) {} }',
  'try, down': 'let q = 3; while (q > 0) { b[p++] = 7; k++; try { g(k, n); q-- } catch (e) {} }',
  'a loop that may run no round': 'let q = 0; while (q < 3) { b[p++] = 7; k++; for (let z = 0; z < (k > n ? 1 : 0); z++) q++ }',
  'switch': 'let q = 0; while (q < 3) { b[p++] = 7; k++; switch (k > n ? 1 : 0) { case 1: q++ } }',
  'a step of nothing': 'let q = 0; while (q < 3) { b[p++] = 7; k++; q += k > n ? 1 : 0 }',
  'a run of nothing': 'let q = 0; while (q < 3) { let run = 1; b[p++] = 7; k++; if (k <= n) run = 0; q += run }',
  'a step back': 'let q = 0; while (q < 3) { b[p++] = 7; k++; q += 1; if (k <= n) q -= 1 }',
  'a step back by a closure': 'let q = 0; const back = () => { if (k <= n) q-- }; while (q < 3) { b[p++] = 7; k++; q++; back() }',
  'a step back in a for': 'for (let q = 0; q < 3; q++) { b[p++] = 7; k++; if (k <= n) q-- }',
  'a for with no step': 'for (let q = 0; q < 3;) { b[p++] = 7; k++; if (k > n) q++ }',
  'a fraction': 'let q = 0; while (q < 3) { b[p++] = 7; q += 0.25 }',
  'a fraction, down': 'for (let q = 3; q > 0; q -= 0.25) b[p++] = 7',
  'a bound that grows': 'let q = 0; while (q < m) { b[p++] = 7; q++ } m += 5',
  'a start that grows': 'let q = m; while (q > 0) { b[p++] = 7; q-- } m += 5',
  'a counter of the frame': 'if (i === 0) m = 3; while (m > 0) { b[p++] = 7; k++; if (k > n) m-- }',
}
// The rounds told exactly: the cursor stays within 12.
const TOLD = {
  'for': 'for (let q = 0; q < 3; q++) b[p++] = 7',
  'for, down': 'for (let q = 3; q > 0; q--) b[p++] = 7',
  'for, down from a byte': 'for (let q = s[i] & 3; q > 0; q--) b[p++] = 7',
  'for, a head of nothing': 'let q = 3; for (; q > 0; --q) b[p++] = 7',
  'for, up from a byte': 'for (let q = s[i] & 1; q < 3; q++) b[p++] = 7',
  'while, up': 'let q = 0; while (q < 3) { b[p++] = 7; q++ }',
  'while, down': 'let q = 3; while (q > 0) { b[p++] = 7; q-- }',
  'both arms': 'let q = 0; while (q < 3) { b[p++] = 7; if (s[i] === n) q++; else q += 2 }',
  'break': 'let q = 0; while (q < 3) { if (s[i] === n) break; b[p++] = 7; q++ }',
  'continue past the step': 'let q = 0; while (q < 3) { q++; if (s[i] === n) continue; b[p++] = 7 }',
  'continue after a step': 'let q = 0; while (q < 3) { if (s[i] === n) { q++; continue } b[p++] = 7; q++ }',
  'a run that grows': 'let q = 0; while (q < 3) { let run = 1; while (run < 3 && s[i] === n + run) run++; b[p++] = 7; q += run }',
  'a second test': 'let q = 0; while (q < 3 && s[i] !== n) { b[p++] = 7; q++ }',
}
const source = (inner, len) => `const b = new Uint8Array(${len}), c = new Uint8Array(3000), s = new Uint8Array(4)
const g = (k, n) => { if (k <= n) throw 1; return 0 }
export let f = (n) => { let p = 0, k = 0, m = 0
  for (let i = 0; i < ${len}; i++) b[i] = 0
  for (let i = 0; i < 4; i++) s[i] = n + i
  for (let i = 0; i < 3000; i++) c[i] = 1
  for (let i = 0; i < 4; i++) { ${inner} }
  let h = p + m
  for (let i = 0; i < 3000; i++) h += c[i] * (i + 1)
  for (let i = 0; i < ${len}; i++) h += b[i] * 100000
  return h }`
const programs = (shapes, lengths) => Object.entries(shapes).flatMap(([name, inner]) =>
  lengths.map(len => ({ name: `${name}, over ${len}`, src: source(inner, len), args: [[3], [100], [2500]] })))

test(sampled('a nested loop runs on past the rounds that leave its counter'), () =>
  population('nested rounds', [...programs(ROUNDS, [4, 13, 1100]), ...programs(TOLD, [11, 12])], { configs: [0, 2, 'size', 'speed'], chunk: 1 }))

test('a nested loop whose every round moves its counter bounds the cursor it steps', () => {
  for (const [name, inner] of Object.entries(TOLD)) {
    const text = compile(source(inner, 12), { optimize: 2, wat: true })
    ok(!/\(local \$p[^\s]* f64\)/.test(text), `${name}: the cursor is a word`)
  }
})
