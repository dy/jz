// A closure a loop makes late in its round runs in the next one, ahead of the text that made it. What a test told of a
// variable the closure writes ends at the call, whichever stands first.
//
// The summary walked a loop's body in the order written and met the closure after the uses it changes
// (src/summary/index.js loopAssigns), so `if (typeof a === 'number') { if (h) h(); … a + 1 … } h = () => { a = 'x' }`
// added 1 to a text as to a number.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// what is known of `a`: its start, the test, the use, what the closure gives it
const KNOWN = {
  'a number': ['5', "typeof a === 'number'", 'a + 1', "a = 'x'"], 'a text': ["'q'", "typeof a === 'string'", 'a + 1', 'a = 7'], 'not null': ['4', 'a != null', "a ?? 'gone'", 'a = null'], 'not undefined': ['4', 'a !== undefined', 'typeof a + a', 'a = undefined'], 'true': ['4', 'a', "a ? 'yes' : 'no'", 'a = 0'],
  'an array': ['[1, 2]', 'Array.isArray(a)', "a.length + '' + a[1]", "a = 'text'"], 'an instance': ['new A()', 'a instanceof A', 'a.m()', 'a = new B()'], 'a record by its tag': ["{ k: 'a', v: 1 }", "a.k === 'a'", 'a.v', "a = { k: 'b', v: 'text' }"],
  'an index of an array': ['1', 'a >= 0 && a < 4', 'xs[a]', 'a = 9'], 'an index of a typed array': ['1', 'a >= 0 && a < 4', 'ts[a]', 'a = 9'], 'an index of a text': ['1', 'a >= 0 && a < 4', 'w.charCodeAt(a)', 'a = 9'], 'a value compared': ['3', 'a === 3', 'a * 2', "a = 'y'"], 'a record': ['{ v: 1 }', 'a !== null', "a === null ? 'gone' : a.v", 'a = null'],
}
// where the closure is kept: what declares it, how it is kept, how it is called
const KEPT = {
  'a variable': ['let h = null;', 'h = G;', 'if (h) h();'], 'an array': ['const hs = [];', 'hs.push(G);', 'for (const g of hs) g();'], 'a field': ['const o = { h: null };', 'o.h = G;', 'if (o.h) o.h();'], "a module's variable": ['H = null;', 'H = G;', 'if (H) H();'],
  'a variable a function calls': ['let h = null; const run = () => { if (h) h() };', 'h = G;', 'run();'], 'a variable a callback calls': ['let h = null;', 'h = G;', '[1].forEach(() => { if (h) h() });'], 'handed on': ['let h = null;', 'h = same(G);', 'if (h) h();'],
}
const TESTS = {
  'in an arm': (t, call, use) => `if (${t}) { ${call} s += ${use} + ','; }`, 'past a jump': (t, call, use) => `if (!(${t})) { s += '-'; continue } ${call} s += ${use} + ',';`, 'in a nested arm': (t, call, use) => `if (n > 0) { if (${t}) { ${call} s += ${use} + ','; } else s += '-'; }`,
  'the use in a block': (t, call, use) => `if (${t}) { ${call} { const v = ${use}; s += v + ','; } }`, 'used twice': (t, call, use) => `if (${t}) { s += ${use} + ';'; ${call} s += ${use} + ','; }`, 'in a loop of its own': (t, call, use) => `if (${t}) for (let j = 0; j < 2; j++) { ${call} s += ${use} + ','; }`,
}
const LOOPS = { 'a for': b => `for (let r = 0; r < n; r++) { ${b} }`, 'a while': b => `let r = 0; while (r++ < n) { ${b} }`, 'a for of': b => `for (const r of [0, 1, 2].slice(0, n)) { ${b} }`, 'a loop down': b => `for (let r = n; r > 0; r--) { ${b} }`, 'a loop in a loop': b => `for (let q = 0; q < 1; q++) for (let r = 0; r < n; r++) { ${b} }` }
const MADE = { 'at the end': (t, keep) => `${t} ${keep}`, 'on a branch': (t, keep) => `${t} if (r !== 7) { ${keep} }`, 'ahead of the test, for the next round': (t, keep) => `if (s.length > 0) { ${keep} } ${t}` }
const GRID = Object.entries(KNOWN).flatMap(([known, [start, t, use, gives]]) => Object.entries(KEPT).flatMap(([kept, [decl, keep, call]]) => Object.entries(TESTS).flatMap(([tested, text]) => Object.entries(LOOPS).flatMap(([form, loop]) => Object.entries(MADE).map(([made, order]) => ({
  name: `${known} ${tested}, the closure kept in ${kept} ${made} of ${form}`, sides: [known, kept, tested, form, made], args: [[1], [3]],
  src: `class A { constructor() { this.v = 1 } m() { return this.v + 1 } }
class B { constructor() { this.v = 't' } m() { return this.v + 2 } }
let H = null
const same = (g) => g
export let f = (n) => { const xs = [1, 2, 3, 4], ts = new Int32Array([5, 6, 7, 8]), w = 'abcd'; let a = ${start}, s = ''; ${decl} ${loop(order(text(t, call, use), keep.replace('G', `() => { ${gives} }`)))} return s }` }))))))

test(sampled('late closures: what a test told of a variable ends where a closure that writes it runs'), () => {
  population('late closures', everyPair(GRID), { configs: [0, 'size', 'speed'], own: ['A', 'B', 'H', 'same'], chunk: 6 })
})
