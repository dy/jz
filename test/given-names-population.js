// What a name holds is told by all the program gives it, never by its declaration alone.
//
// A module's `let st = {}` was called a dictionary for its declaration and the keys written into it
// (src/summary/index.js dictGlobals): given `{ x: 1 }` by a function, every read of `st.x` probed that
// object's block as a table of keys and found nothing. A module's `let a = new Float64Array(3)` kept that
// length when it was given a list or a text (src/compile/plan/scope.js moduleGlobalKinds).
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// what the name is declared
const DECLARED = {
  'an empty object': 'let st = {}', 'an exported empty object': 'export let st = {}', 'nothing': 'let st', 'a null': 'let st = null', 'an object': 'let st = { x: 7 }', 'an object of other keys': 'let st = { q: 1, x: 2 }',
  'a list': 'let st = [1, 2]', 'a Map': 'let st = new Map([["x", 4]])', 'a number': 'let st = 5', 'a text': 'let st = "abcdefgh"', 'a typed array': 'let st = new Float64Array(3)',
}
// what it is given
const GIVEN = {
  'an empty object': '{}', 'an object': '{ x: 1 }', 'an object of other keys': '{ w: 9, x: 1 }', "a function's object": 'mk(n)', "a function's empty object": 'none()', 'an object another name holds': 'held', 'a parsed object': "JSON.parse('{\"x\":1}')",
  'one of two objects': 'n > 2 ? { x: 1 } : {}', 'a copy': '{ ...held }', 'an argument handed back': 'same(held)', 'a list': '[4, 5, n]', 'a number': 'n', 'a text': '"xyzxyzxyz"', 'a null': 'null', 'a Map': 'new Map([["x", n]])', 'a typed array': 'new Int8Array(n + 1)',
}
// what is done with it (a store into a text or a number throws in a module, and is caught)
const USED = {
  'a field read': 'return typeof st?.x + st?.x', 'fields stored': 'st.x = n; st.y = 2; return typeof st.x + st.x + st.y', 'a field stepped': 'st.x += n; return String(st.x)', 'a key stored': 'st["k" + n] = n; return String(st["k" + n]) + st.x',
  'a field and a key stored': 'st.y = n; st["k" + n] = 7; return st.x + "" + st.y + st["k" + n] + Object.keys(st).join()', 'its length': 'return String(st?.length)', 'an element read': 'return String(st?.[1])',
  'its text': 'return JSON.stringify(st) + (st == null) + typeof st', 'a list kept under a key': 'st["k" + n] = [n]; return st["k" + n].length + String(st["k" + n]) + st.x', 'another name for it': 'const t = st; t.y = 6; t["k" + n] = 5; return String(st["k" + n]) + st.y',
  'handed to a function': 'const t = put(st, n); return String(st.y) + t["k" + n]', 'a table filled in a loop': 'for (let i = 0; i < 5; i++) st["k" + (i % 3)] = (st["k" + (i % 3)] || 0) + i; return st.k0 + "" + st.k1 + st["k2"]',
}
// where it stands and who gives it
const PLACED = {
  "the module's, given by the export": (d, g, u) => `${d}\nexport let f = (n) => { try { st = ${g}; ${u} } catch (e) { return 'threw' } }`,
  "the module's, given on a branch": (d, g, u) => `${d}\nexport let f = (n) => { try { if (n > 1) st = ${g}; ${u} } catch (e) { return 'threw' } }`,
  "the module's, given by another function": (d, g, u) => `${d}\nconst give = (n) => { st = ${g} }\nexport let f = (n) => { try { if (n > 1) give(n); ${u} } catch (e) { return 'threw' } }`,
  "a function's own": (d, g, u) => `export let f = (n) => { try { ${d.replace('export ', '')}; if (n > 1) st = ${g}; ${u} } catch (e) { return 'threw' } }`,
  "a function's, given by a closure": (d, g, u) => `export let f = (n) => { try { ${d.replace('export ', '')}; const give = () => { st = ${g} }; if (n > 1) give(); ${u} } catch (e) { return 'threw' } }`,
}
const GRID = Object.entries(PLACED).flatMap(([placed, text]) => Object.entries(DECLARED).flatMap(([declared, d]) => Object.entries(GIVEN).flatMap(([given, g]) => Object.entries(USED).map(([used, u]) => ({
  name: `${placed}, declared ${declared}, given ${given}: ${used}`, sides: [placed, declared, given, used], args: [[1], [3]],
  src: `const held = { x: 1, z: 2 }, mk = (n) => ({ x: n }), none = () => ({}), same = (o) => o, put = (o, n) => { o['k' + n] = 8; o.y = 1; return o }\n${text(d, g, u)}` })))))

test(sampled('names: what a name holds is told by all it is given, whatever its declaration says'), () => {
  population('names given another value', everyPair(GRID), { configs: [0, 'size', 'speed'], own: ['st', 'held', 'mk', 'none', 'same', 'put', 'give'], chunk: 6 })
})
