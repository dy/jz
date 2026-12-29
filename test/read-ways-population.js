// A field or an element read once for several reads (src/compile/cse-load.js) is read again past a store that may reach
// it, and past the ways out of a statement each of them asks for itself: an arm that ends in a `break` of a label comes
// to what stands past the label with what the arm wrote, and without what the rest of the label read.
//
// Main read `xs[i]` past `L: { if (c) break L; s = xs[i] }` out of the variable the skipped read was to fill: 0, or
// undefined. An arm that leaves for good (a return, a throw, a `continue`) hands nothing to the statements after it.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// where the value read stands: what a run declares, and the read (and store) itself
const PLACES = {
  "a record's field": ['const o = { a: 5, b: 1 };', 'o.a'], "an array's element": ['const xs = [5, 6, 7, 8], i = c & 3;', 'xs[i]'],
  "a typed array's element": ['const xs = new Float64Array([5, 6, 7, 8]), i = c & 3;', 'xs[i]'], "a module array's element": ['const i = c & 3;', 'ms[i]'],
  "an instance's field": ['', 'kept.a'], "an element through an instance's field": ['const i = c & 3;', 'kept.v[i]'],
}
// what stands at each letter: nothing, a read, a store, the two
const PARTS = { nothing: () => '', 'a read': r => `s = s * 3 + ${r};`, 'a store': r => `${r} = s + c;`, 'a store of a read': r => `${r} = ${r} + 1;` }
// the ways out: how the parts stand, each a letter
const WAYS = {
  'a break of a label': 'L: { A if (c > 2) { B break L } C } D', 'a break of a label with an arm beside it': 'L: { A if (c > 2) { B break L } else { C } } D',
  'a break behind a break': 'L: { A if (c > 2) break L; B if (c > 1) { C break L } } D', 'a break of the outer label': 'M: { L: { A if (c > 2) { B break M } C } if (c > 1) break M; s += 1 } D',
  'a break of a label out of a loop': 'L: { A for (let j = 0; j < 3; j++) { if (j === c) { B break L } C } } D', 'a continue and a break': 'for (let j = 0; j < 3; j++) { A if (j === c) { B continue } C if (j + 2 > c) break; } D',
  'a continue of the outer loop': 'L: for (let k = 0; k < 2; k++) { A for (let j = 0; j < 3; j++) { if (j === c) { B continue L } C } } D', 'an early return': 'A if (c > 2) { B return s } C D',
  "a helper's early return": 'const h = () => { A if (c > 2) { B return 1 } C return 2 }; s += h(); D', 'both arms, one that returns': 'A if (c > 1) { B if (c > 2) { C return s } } else { D return s } A',
  'a throw caught': 'try { A if (c > 2) { B throw 1 } C } catch (e) { s += 1 } D', 'a throw past a finalizer': 'try { try { A if (c > 2) { B throw 1 } } finally { C } } catch (e) { s += 1 } D',
  'a switch': 'A switch (c) { case 1: B break; case 3: C default: s += 1 } D', 'a switch in a label': 'L: { switch (c) { case 1: A break; case 3: B break L; default: C } s += 1 } D',
  'a do of one round': 'do { A if (c > 2) { B break } C } while (false); D', 'a conditional beside a break': 'L: { A if (c > 2) break L; s += c > 1 ? 1 : 2; B } C D',
}
const SIDES = Object.entries(PARTS), all = []
for (const [place, [made, read]] of Object.entries(PLACES)) for (const [way, text] of Object.entries(WAYS)) for (const [a, A] of SIDES) for (const [b, B] of SIDES) for (const [c, C] of SIDES) for (const [d, D] of SIDES) all.push({
  name: `${place}, ${way}: ${a}, ${b}, ${c}, ${d}`, sides: [`${place}, ${way}`, `C ${c}, D ${d}`, `A ${a}`, `B ${b}`], args: [[0], [1], [2], [3], [7]],
  src: `let kept, ms\nclass K { constructor() { this.a = 5; this.v = [5, 6, 7, 8] } }
const run = (c) => { let s = 1; ${made} ${text.replace(/\b[ABCD]\b/g, (p) => ({ A, B, C, D })[p](read))} return s + ',' + ${read} }
export let f = (c) => { kept = new K(); ms = [5, 6, 7, 8]; return run(c) }`,
})

test(sampled('ways out: a read made once is made again where a way out did not make it or a store came between'), () => {
  population('ways out', everyPair(all), { configs: ['size', 'speed'], own: ['kept', 'ms', 'K', 'run'], chunk: 12 })
})
