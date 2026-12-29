// A loop takes the counters that live outside it: one its init assigns, or its step moves, that nothing outside the loop
// reads is declared by the loop's own head, starting where the name stood when the loop was reached
// (src/compile/plan/counted-loops.js settleCounters), so a start read off the name itself (`for (i = i - 1; …)`), a loop
// run again from where it stopped, and a name read past the loop or by a closure keep their meaning. Two counters that
// meet, over each way of giving them their starts, each form of loop, and each place the loop stands in.
import test from 'tst'
import { population, sampled } from './_population.js'

const STARTS = {
  'declared': 'let lo = 0, hi = n;',
  'assigned': 'let lo, hi; lo = 0; hi = n;',
  'read between': 'let lo = 0; let hi = n; s += hi;',
  'from themselves': 'let lo = 1, hi = n; lo = lo + 1; hi -= 1;',
  'by an arm': 'let lo = 0, hi = n; if (n > 5) { lo = 2; hi = n - 1 }',
}
const LOOPS = {
  'while': 'while (lo < hi) { B; lo++; hi-- }',
  'for': 'for (; lo < hi; lo++, hi--) { B }',
  'from itself': 'for (lo = lo + 1; lo < hi; lo++, hi--) { B }',
  'from the other': 'for (lo = hi - 3; lo < hi; lo++, hi--) { B }',
  'both set': 'for (lo = 1, hi = n - 1; lo < hi; lo++, hi--) { B }',
  'one stepped by the init': 'for (let q = lo++; lo < hi; lo++, hi--) { B; s += q }',
  'one set by the init': 'for (let q = (hi = n + 1); lo < hi; lo++, hi--) { B; s += q }',
  'a counter beside': 'for (let q = 0; lo < hi && q < 6; lo++, hi--, q++) { B }',
  'do': 'do { B; lo++; hi-- } while (lo < hi)',
  'left by a break': 'while (true) { if (lo >= hi) break; B; lo++; hi-- }',
  'past a continue': 'while (lo < hi) { if ((lo + hi) % 3 === 0) { lo++; continue } B; lo++; hi-- }',
  'by steps of its own': 'while (lo < hi) { B; lo += 2; hi -= 1 }',
  'one read after its step': 'while (lo < hi) { B; lo++; s += lo; hi-- }',
}
const PLACES = {
  'alone': (s, l) => `${s} ${l}`,
  'each round': (s, l) => `for (let r = 0; r < 3; r++) { ${s} ${l} }`,
  'on from where it stopped': (s, l) => `${s} for (let r = 0; r < 3; r++) { ${l} }`,
  'one end set each round': (s, l) => `${s} for (let r = 0; r < 3; r++) { hi = n + r; ${l} }`,
  'read after': (s, l) => `${s} ${l} s += lo * 1000 + hi`,
  'written after': (s, l) => `${s} ${l} lo = 9; s += lo`,
  'held by a closure': (s, l) => `${s} const ends = () => lo * 7 + hi; ${l} s += ends()`,
  'in a callback': (s, l) => `[1, 2].forEach((r) => { ${s} ${l} })`,
  'in a try': (s, l) => `${s} try { ${l} if (n > 4) throw 1 } catch (e) { s += lo }`,
}
const programs = Object.entries(PLACES).flatMap(([place, at]) => Object.entries(STARTS).flatMap(([start, s]) =>
  Object.entries(LOOPS).map(([form, l]) => ({ name: `${form}, ${start}, ${place}`, args: [[0], [1], [6], [11], [7.5]],
    src: `export let f = (n) => { let s = 0; ${at(s, l.replace('B', 's = s * 3 % 1000003 + lo * 10 + hi'))}; return s }` }))))

test(sampled('a loop takes the counters that live outside it'), () =>
  population('outer counters', programs, { configs: [0, 2, 'size', 'speed'], chunk: 13 }))
