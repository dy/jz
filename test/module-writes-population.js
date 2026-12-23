// A module's own statements read a name its functions write: what the declaration says of the name (its range,
// its sign, its constructor, its one regular expression) is no fact of it past a call that runs one of them
// (src/compile/active-function.js `writtenElsewhere`). Each value a function writes, each way it is called,
// each way the module reads the name, against Node. A function that writes the name reads it so too: what its own
// write gives is no fact of what the name held before (src/compile/analyze/trackers.js).
import test from 'tst'
import { population, sampled } from './_population.js'

// What the name is declared as, and what the function writes.
const NUMBERS = {
  'a digit, then two': ['0', '70'], 'a sign': ['1', '-1'], 'a fraction': ['1', '1.5'], 'a large word': ['3', '100000'], 'past a word': ['1', '4000000000'],
  'not a number': ['1', 'NaN'], 'a hash step': ['2166136261', 'Math.imul(s ^ 7, 16777619)'], 'a step': ['0', 's * 3 + 40'], 'the length of an array': ['0', 'bytes.length'],
}
const NUMBER_READS = {
  text: "s + ' '", product: 's * s', half: 's / 2 | 0', remainder: 's % 4', shift: '1 << s', word: 's >>> 0', order: 's < 5', equal: 's === 1', floor: 'Math.floor(s / 4)',
  element: 'String(bytes[s])', 'element of an array': 'String(list[s])', unit: "'abc'.charCodeAt(s)", negated: '-s', listed: '[s, s + 1].join()', stored: '{ const a = new Int32Array(1); a[0] = s; return a[0] }',
  'a loop bound': '{ let n = 0; for (let i = 0; i < s && i < 9; i++) n += bytes[i] ?? 100; return n }', 'a guard': "s < 2 ? bytes[s] : 'none'", copied: '{ const was = s; return was * 2 }',
}
// Each way the module's statements come to run the write `W` of the name.
const WAYS = {
  'a call': (W) => [`const g = () => { ${W} }`, 'g()'],
  'a call of a call': (W) => [`const h = () => { ${W} }; function g() { h() }`, 'g()'],
  'a value': (W) => [`function h() { ${W} } const g = h`, 'g()'],
  'a method': (W) => [`const o = { g() { ${W} } }`, 'o.g()'],
  'a constructor': (W) => [`class A { constructor() { ${W} } }`, 'new A()'],
  'an accessor of a class': (W) => [`class A { get p() { ${W}; return 1 } } const o = new A()`, 'o.p'],
  'an accessor of a literal': (W) => [`const o = { set p(v) { ${W} } }`, 'o.p = 1'],
  'a callback': (W) => ['', `[1].forEach(() => { ${W} })`],
  'a named callback': (W) => [`const g = () => { ${W} }`, '[1].map(g)'],
  'a conversion': (W) => [`const o = { toString() { ${W}; return 'o' } }`, "note('' + o)"],
  'a default': (W, v) => [`const g = (x = (${W})) => x`, 'g()'],
  'a generator': (W) => [`function* g() { ${W}; yield 1 }`, 'note([...g()].length)'],
}
// Where the read stands: after the call, or in a loop that makes the call.
const PLACES = {
  after: (call, read) => `${call}; const r = '' + ${read}`,
  'in a loop': (call, read) => `let r = ''; for (let k = 0; k < 3; k++) { r += ${read} + ';'; if (k === 1) { ${call} } }`,
  'in a block': (call, read) => `let r = 'none'; if (list.length > 1) { ${call}; r = '' + ${read} }`,
}
const HEAD = 'const bytes = new Uint8Array([7, 8, 9]), list = [7, 8, 9]; const notes = []; const note = (v) => { notes.push(v) }'
const inline = (read) => read.startsWith('{') ? `(() => ${read})()` : `(${read})`
const make = (name, first, W, way, read, place) => {
  const [decl, call] = WAYS[way](W)
  return { name: `${name}, written by ${way}, read ${place}: ${read}`, args: [[]], src: `${HEAD}; let s = ${first}; ${decl}; ${PLACES[place](call, inline(read))}; export const f = () => r + notes.join()` }
}

const ways = Object.keys(WAYS), places = Object.keys(PLACES), numbers = []
// (each value by each read, three of the ways and one of the places for each, dealt in turn)
Object.entries(NUMBERS).forEach(([name, [first, next]], v) => Object.values(NUMBER_READS).forEach((read, k) => {
  for (let t = 0; t < 3; t++) numbers.push(make(name, first, `s = ${next}`, ways[(v * 5 + k + t * 4) % ways.length], read, places[(v + k + t) % places.length]))
}))

// The other kinds: what the name holds first, what the function writes, how it is read.
const VALUES = [
  ['null', '[1, 2, 3]', ['s === null', 's?.length', "s ? s[2] : 'no'"]],
  ['null', '{ v: 4 }', ['s === null', "s ? s.v : 'no'"]],
  ['undefined', '70', ['String(s)', 's === undefined', 's ?? 5']],
  ['false', 'true', ['String(s)', "s ? 'yes' : 'no'", '!s']],
  ["'a'", "'longer than six'", ['s.length', "s + '!'", 's.charCodeAt(1)', "s === 'a'", 's.slice(-3)']],
  ['1', "'x'", ['typeof s', 's + 1', 'String(s)', 's == 1']],
  ['1n', '70n', ['String(s)', 's === 1n', 'String(s * 2n)']],
  ['{ a: 1, b: 2 }', '{ b: 5, a: 70 }', ['s.a', "s.a + '/' + s.b", 'JSON.stringify(s)']],
  ['{ kind: 1, v: 2 }', '{ kind: 2, w: 70 }', ['s.kind === 1 ? s.v : s.w', 'Object.keys(s).join()']],
  ['[1, 2]', "['x', 'y', 'z']", ['s.length', 's[2]', 's.join()', 'typeof s[0]']],
  ['[{ x: 1 }]', '[{ y: 5, x: 70 }, { x: 2 }]', ['s[0].x', 's.length', 's.map((e) => e.x).join()']],
  ['new Uint8Array(4)', 'new Float64Array([1.5, -2])', ['s.length', 'String(s[0])', 'String(s[3])', 's.byteLength', 's instanceof Uint8Array']],
  ['new Uint8Array([1, 2, 3, 4])', 'new Uint8Array([9])', ['s.length', 'String(s[3])', 's.join()']],
  ['new Uint8Array([1, 2, 3, 4]).subarray(1, 3)', 'new Uint8Array([9, 8, 7, 6]).subarray(2)', ['s.length', 's[0]', 's.byteOffset']],
  ['new Map([[1, 2]])', 'new Map()', ['String(s.get(1))', 's.size']],
  ["'abcdefgh'.slice(2, 5)", "'zz'.slice(1)", ['s', 's.length']],
  ['(x) => x + 1', '(x) => x * 10', ['s(5)']],
]
// What a function writes into the value the name keeps.
const KEPT = [
  ['{ a: 1, b: 2 }', 's.a = 70', ['s.a', "s.a + '/' + s.b"]], ['{ a: 1 }', 's.z = 70', ['Object.keys(s).join()', 'String(s.z)']],
  ['[1, 2]', 's.push(70)', ['s.length', 'String(s[2])', 's.join()']], ['[1, 2, 3, 4]', 's.length = 1', ['s.length', 'String(s[3])']], ['[1, 2]', "s[0] = 'ab'", ['s[0]', 'typeof s[0]']],
  ['new Int32Array(4)', 's[1] = 70', ["s[1] + ' '", 's.join()']], ['{}', "s['k' + 1] = (s['k' + 1] || 0) + 1", ['Object.keys(s).length', 'String(s.k1)']],
]
const others = []
for (const [list, write] of [[VALUES, (next) => `s = ${next}`], [KEPT, (next) => next]]) list.forEach(([first, next, reads], v) => reads.forEach((read, k) => {
  for (let t = 0; t < 4; t++) others.push(make(first, first, write(next), ways[(v * 5 + k + t * 3) % ways.length], read, places[(v + k + t) % places.length]))
}))

// A function that writes the name and reads it, before and after.
const WITHIN = {
  'in its loop': (W, read) => `let r = ''; for (let k = 0; k < 3; k++) { r += ${read} + ';'; if (k === 1) { ${W} } } return r`,
  'past an arm': (W, read) => `let r = ''; if (n > 1) { ${W} } r += ${read}; return r`,
  'on either side of a call': (W, read) => `let r = '' + ${read}; if (n > 1) { ${W}; note(1) } r += ${read}; return r`,
}
const within = [], places2 = Object.keys(WITHIN)
const reads = [...Object.entries(NUMBERS).flatMap(([name, [first, next]]) => Object.values(NUMBER_READS).map((read) => [name, first, `s = ${next}`, read])),
  ...VALUES.flatMap(([first, next, reads]) => reads.map((read) => [first, first, `s = ${next}`, read])), ...KEPT.flatMap(([first, next, reads]) => reads.map((read) => [first, first, next, read]))]
reads.forEach(([name, first, W, read], v) => { for (let t = 0; t < 2; t++) {
  const place = places2[(v + t) % places2.length]
  within.push({ name: `${name}, written by the function that reads it ${place}: ${read}`, args: [[1], [2], [1], [3]], src: `${HEAD}; let s = ${first}; export const f = (n) => { ${WITHIN[place](W, inline(read))} }; export const g = () => notes.length` })
} })

const OWN = ['bytes', 'list', 'notes', 'note', 's', 'g', 'h', 'o', 'A', 'r'], AT = { own: OWN, chunk: 40 }
const all = [...numbers, ...others]
test(sampled('a module\'s statements read the names its functions write: as Node'), () => {
  population('names functions write', all, { configs: [2], ...AT })
  population('names functions write, the speed tier', all.filter((_, i) => i % 2 === 1), { configs: ['speed'], ...AT })
  population('names functions write, level 0 and the size tier', all.filter((_, i) => i % 3 === 1), { configs: [0, 'size'], ...AT })
})
test(sampled('a function reads the module\'s name it writes: as Node'), () => {
  population('names a function writes', within, { configs: [2], ...AT })
  population('names a function writes, the other levels', within.filter((_, i) => i % 3 === 1), { configs: [0, 'size', 'speed'], ...AT })
})

// An array of the module's that a function replaces with a shorter one (`pre`, from the third call on): an index
// inside the first one's length may be past the second's.
const READERS = {
  'a read': 'return s[i & 7]', 'a binding': 'const a = s[i & 7]; return a', 'a binding, then a store': 'const a = s[i & 7]; s[i + 2 & 7] = a + 1; return a',
  'a helper': 'return at(i & 7)', 'a helper\'s binding': 'const v = at(i & 7); return v === undefined ? -1 : v + 1', 'a loop': 'let n = 0; for (let k = 0; k < 8; k++) n += s[k] === undefined ? 1000 : s[k]; return n',
  'a loop up to its length': 'let n = 0; for (let k = 0; k < s.length; k++) n += s[k] + 1; return n', 'a sum': 'return s[i & 3] + s[i & 1]', 'a word': 'return s[i & 7] | 0',
}
const replaced = []
for (const type of ['Int16Array', 'Uint8Array', 'Int32Array', 'Float64Array']) for (const [name, body] of Object.entries(READERS)) for (const [how, cut] of [['a function', '{ s = new T(2); s[0] = 9 }'], ['a call', '{ s = make(2); s[0] = 9 }']])
  replaced.push({ name: `${type}, replaced by ${how}, ${name}`, args: [[1], [5], [10], [11], [13], [2], [7]],
    src: `const make = (n) => new ${type}(n); let s = new ${type}(8); s[1] = 25; s[5] = 7; const cut = () => ${cut.replace('T', type)}; const at = (p) => s[p]; export const pre = (i) => { if (i > 9) cut() }; export const f = (i) => { ${body} }` })
test(sampled('an array of the module\'s that a function replaces with a shorter one: as Node'), () => {
  population('a replaced array', replaced, { configs: [2, 'speed'], own: ['make', 's', 'cut', 'at'], chunk: 24 })
  population('a replaced array, level 0 and the size tier', replaced.filter((_, i) => i % 2 === 0), { configs: [0, 'size'], own: ['make', 's', 'cut', 'at'], chunk: 24 })
})
