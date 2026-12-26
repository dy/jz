// A name that holds a length keeps the number, whatever becomes of the array: a sequence walked by such a bound, an
// element read each round, and something that takes elements from it, gives its name another one or, where the array
// read was made with the count of the first, adds to that one. A read past the end is undefined.
//
// The summary kept a length for its loop by the order it walks statements in (src/summary/index.js): what stood between
// the two ended it, what a loop's head did, an outer round, a closure or a function called did not, and a `let` given
// another value between two rounds of an outer loop bounded the next. Those reads took the words behind the array: 0 for
// undefined, or whatever lay there.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const SEQUENCES = {
  'numbers': { make: '[1, 2, 3, 4, 5]', less: '[9]', read: 'xs[k]' },
  'strings': { make: "['a', 'b', 'c', 'd']", less: "['z']", read: 'xs[k]' },
  'a typed array': { make: 'new Float64Array([1, 2, 3, 4, 5])', less: 'new Float64Array([9])', read: 'xs[k]' },
  'a string': { make: "'abcde'", less: "'z'", read: 'xs.charCodeAt(k)' },
  // (the array read is another, made as long as the first one was)
  'an array of the count': { make: '[1, 2, 3]', less: '[9]', read: 'ys[k]', also: 'const n0 = xs.length; const ys = new Array(n0); for (let j = 0; j < n0; j++) ys[j] = j + 7;' },
}
const ARRAYS = ['numbers', 'strings'], ANY = Object.keys(SEQUENCES), COUNT = ['an array of the count']
// what happens to the sequence: the kinds it is of, an expression, what it needs declared
const ACTS = {
  'pop': [ARRAYS, 'xs.pop()'], 'shift': [ARRAYS, 'xs.shift()'], 'splice': [ARRAYS, 'xs.splice(0, 2)'], 'a shorter length': [ARRAYS, '(xs.length = 2)'], 'a length by its name': [ARRAYS, "(xs['length'] = 2)"],
  'a length less one': [ARRAYS, 'xs.length--'], 'pop in a function': [ARRAYS, 'cut()', 'const cut = () => xs.pop();'], 'pop by another name': [ARRAYS, 'zs.pop()', 'const zs = xs;'],
  'pop in a getter': [ARRAYS, 'o.x', 'const o = { get x() { return xs.pop() } };'], 'pop in a setter': [ARRAYS, '(o.x = 1)', 'const o = { set x(v) { xs.pop() } };'],
  'pop in a conversion': [ARRAYS, '+w', 'const w = { valueOf() { xs.pop(); return 1 } };'], 'pop in a function held': [ARRAYS, 'h[0]()', 'const h = [() => xs.pop()];'],
  'a length through a name of a number or it': [ARRAYS, '(v.length = 1)', 'let v = n > 5 ? 5 : xs;'],
  'another sequence': [ANY, '(xs = LESS)'], 'another in a function': [ANY, 'anew()', 'const anew = () => { xs = LESS };'], 'nothing': [ANY, '0'],
  // (up to nine: a loop up to the length itself ends)
  'push': [COUNT, 'xs.length < 9 && xs.push(1)'], 'a longer length': [COUNT, '(xs.length = 6)'], 'unshift': [COUNT, 'xs.length < 9 && xs.unshift(1)'], 'push in a function': [COUNT, 'add()', 'const add = () => xs.length < 9 && xs.push(1);'],
}
// how the bound is held: the declaration, given what the same statement does after it, and the bound's name
const HOLDS = {
  'the length itself': [() => '', 'xs.length'], 'a const': [t => `const e = xs.length${t && `, v0 = ${t}`};`, 'e'], 'a let': [t => `let e = xs.length${t && `, v0 = ${t}`};`, 'e'],
  'a let given later': [t => `let e; e = xs.length; ${t};`, 'e'], 'the least of two': [t => `const e = Math.min(xs.length, 7)${t && `, v0 = ${t}`};`, 'e'],
  'through a name': [t => `const d = xs.length${t && `, v0 = ${t}`}; const e = d;`, 'e'], 'a word': [t => `const e = xs.length | 0; ${t};`, 'e'],
  'none below zero': [t => `const e = Math.max(Math.min(xs.length, 7), 0) | 0; ${t};`, 'e'], 'a let given anew': [t => `let e = xs.length; ${t};`, 'e', 'e = 6;'],
}
const loop = (form) => (e, { head = '', test = '', step = '', before = '', after = '', around = r => r } = {}, read) => form(e, head, test, step, `${before} ${around(`s = ${read}; out += s + ',';`)} ${after}`)
const LOOPS = {
  'up': loop((e, h, t, s, b) => `for (let k = 0${h}; k < ${e}${t}; k++${s}) { ${b} }`), 'down': loop((e, h, t, s, b) => `for (let k = ${e} - 1${h}; k >= 0${t}; k--${s}) { ${b} }`),
  'the bound first': loop((e, h, t, s, b) => `for (let k = 0${h}; ${e} > k${t}; k++${s}) { ${b} }`), 'up in a while': loop((e, h, t, s, b) => `{ let k = 0${h}; while (k < ${e}${t}) { ${b} k++${s} } }`),
  'down in a while': loop((e, h, t, s, b) => `{ let k = ${e} - 1${h}; while (k >= 0${t}) { ${b} k--${s} } }`),
}
// where the act stands: `h` declares the bound, `l` is the loop, `a` the act
const PLACES = {
  'in the statement that holds the length': (h, l, a) => `${h(a)} ${l()}`, 'between the two': (h, l, a) => `${h('')} ${a}; ${l()}`,
  'in the head': (h, l, a) => `${h('')} ${l({ head: `, v1 = ${a}` })}`, 'in the test': (h, l, a) => `${h('')} ${l({ test: ` && ((${a}), 1)` })}`, 'in the step': (h, l, a) => `${h('')} ${l({ step: `, ${a}` })}`,
  'ahead of the read': (h, l, a) => `${h('')} ${l({ before: `${a};` })}`, 'after the read': (h, l, a) => `${h('')} ${l({ after: `${a};` })}`,
  "in a nested loop's head": (h, l, a) => `${h('')} ${l({ around: r => `for (let j = 0, v2 = ${a}; j < 2; j++) { ${r} }` })}`, "in a nested loop's step": (h, l, a) => `${h('')} ${l({ around: r => `for (let j = 0; j < 2; j++, ${a}) { ${r} }` })}`,
  'in an outer round': (h, l, a) => `${h('')} for (let r = 0; r < 2; r++) { ${l()} ${a}; }`, "in an outer loop's step": (h, l, a) => `${h('')} for (let r = 0; r < 2; r++, ${a}) { ${l()} }`,
  "in an outer loop's test": (h, l, a) => `${h('')} for (let r = 0; r < 2 && ((${a}), 1); r++) { ${l()} }`, 'in an outer while': (h, l, a) => `${h('')} let r = 2; while (r--) { ${l()} ${a}; }`,
  'in an arm': (h, l, a) => `${h('')} if (n > 1) { ${a}; } ${l()}`, 'in a choice': (h, l, a) => `${h('')} n > 1 ? ${a} : 0; ${l()}`, 'ahead of a throw': (h, l, a) => `${h('')} try { ${a}; throw 1 } catch (q) { s = 1 } ${l()}`,
  'in a closure': (h, l, a) => `${h('')} const g = () => { ${a} }; g(); ${l()}`, 'ahead of a closure that loops': (h, l, a) => `${h('')} const g = () => { ${l()} }; ${a}; g();`,
  'in a closure of the round before': (h, l, a) => `${h('')} let late = null; for (let r = 0; r < 3; r++) { if (late) late(); ${l()} late = () => { ${a} } }`,
  'in a callback': (h, l, a) => `${h('')} [1].forEach(() => { ${a} }); ${l()}`, 'in an order': (h, l, a) => `${h('')} [2, 1].sort((p, q) => { ${a}; return p - q }); ${l()}`,
}
const GRID = []
for (const [kind, { make, less, read, also = '' }] of Object.entries(SEQUENCES)) for (const [act, [kinds, does, needs = '']] of Object.entries(ACTS)) if (kinds.includes(kind))
  for (const [held, [hold, e, anew = '']] of Object.entries(HOLDS)) for (const [form, walk] of Object.entries(LOOPS)) for (const [place, at] of Object.entries(PLACES)) {
    const text = at(hold, (parts = {}) => walk(e, anew ? { ...parts, after: `${parts.after ?? ''} ${anew}` } : parts, read), does)
    GRID.push({ name: `${kind}, ${act} ${place}, ${held}, ${form}`, sides: [kind, act, held, form, place], args: [[0], [3]],
      src: `export let f = (n) => { let xs = ${make}, s = 0, out = ''; ${also} ${needs} ${text} return out + '|' + xs.length }`.replaceAll('LESS', less) })
  }

test(sampled('held lengths: a bound taken of a sequence outlives what happens to it'), () => {
  population('held lengths', everyPair(GRID), { configs: [0, 'size', 'speed'], chunk: 6 })
})
