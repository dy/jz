// What a name of a module holds is known ahead of the run, by a pattern of `new RegExp`, a computed key, a template, only
// where nothing of the program changes it (src/prepare/steady.js), and of that one binding (src/prepare/literals.js). Each
// program here changes it, or has another binding of its name beside it: every answer is JavaScript's.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { jz, oracle } from './util.js'

const said = (call) => { try { return String(call()) } catch (e) { return `throws ${e?.constructor?.name}` } }
// rows `[label, source exporting f, the modules it imports]`: a program of several says its answer
const agrees = (rows, at = levels(0, 2, 3)) => {
  for (const [label, src, modules, want = said(oracle(src).f)] of rows) for (const optimize of at)
    is(said(() => jz(src, { optimize, ...(modules && { modules }) }).exports.f()), want, `${label}, at ${optimize}`)
}

test('steady names: a field read as a key is what the table holds then', () => agrees([
  ['a state picks a name', `const state = { mode: 'idle' }, names = { idle: 1, run: 2 }
    const set = (m) => { state.mode = m }
    export const f = () => { const a = names[state.mode]; set('run'); return a + ',' + names[state.mode] }`],
  ['a state picks a function', `const state = { mode: 'idle' }, on = { idle: () => 1, run: () => 2 }
    export const f = () => { const a = on[state.mode](); state.mode = 'run'; return a + ',' + on[state.mode]() }`],
  ['a counter picks an element', `const state = { i: 0 }, xs = [10, 20, 30]
    export const f = () => { let s = ''; for (let k = 0; k < 3; k++) { s += xs[state.i] + ' '; state.i++ } return s }`],
  ['a computed key', `const cfg = { name: 'a' }
    export const f = () => { const o = { [cfg.name]: 1 }; cfg.name = 'b'; return Object.keys(o) + ',' + Object.keys({ [cfg.name]: 2 }) }`],
  ['a store', `const cfg = { name: 'a' }
    export const f = () => { const o = {}; o[cfg.name] = 1; cfg.name = 'b'; o[cfg.name] = 2; return JSON.stringify(o) }`],
  ['a key that stays', `const K = { A: 'x', B: 'y' }
    export const f = () => { const o = { [K.A]: 1, [K.B]: 2 }; return o.x + o[K.B] + Object.keys(o).join() }`],
]))

test('steady names: an assignment that does not run is not made', () => agrees([
  ['a condition not met', "let X = 'a', y = 0\nif (y) X = 'c'\nexport const f = () => `<${X}>` + Object.keys({ [X]: 1 })"],
  ['a loop that does not run', "let X = 'a', y = 0\nfor (; y;) X = 'c'\nexport const f = () => `<${X}>` + Object.keys({ [X]: 1 })"],
  ['a list', "let X = ['a'], y = 0\nwhile (y) { X = ['c'] }\nexport const f = () => `<${X.join()}>` + Object.keys({ [X.join('|')]: 1 })"],
  ['a logical assignment', "let X = 'a', Y = 'b'\nX ??= 'c'\nY ||= 'c'\nexport const f = () => `<${X}${Y}>`"],
  ['a name given its text in a condition alone', "var X\nlet y = 0\nif (y) { X = 'c' }\nfunction r() { return '<' + X + '>' }\nexport const f = () => r()"],
  ['one of two arms', "var X\nlet y = 0\ny ? X = 'b' : X = 'c'\nfunction r() { return '<' + X + '>' }\nexport const f = () => r()"],
  ['ahead of a throw', "var X\nconst boom = () => { throw 1 }\ntry { boom(); X = 'c' } catch {}\nfunction r() { return '<' + X + '>' }\nexport const f = () => r()"],
  ['a reader called ahead of it', "const e = r()\nvar X = 'a'\nfunction r() { return Object.keys({ [X]: 1 }).join() }\nexport const f = () => e + r()"],
]))

// a list `X` changed by `write`, read by `read`: in the program, in a function, in a module, and changed by who imports it
const listed = (reader, changes) => Object.entries(changes).flatMap(([name, change]) => {
  const text = `const X = ['a', 'b']\nconst read = () => ${reader}\nconst write = () => { ${change} }`, src = `${text}\nexport const f = () => read() + (write(), read())`, want = said(oracle(src).f)
  return [
    [name, src, null, want], [`${name}, in a function`, `export const f = () => {\n${text}\nreturn read() + (write(), read()) }`, null, want],
    [`${name}, in a module`, "import { read, write } from './a.js'\nexport const f = () => read() + (write(), read())", { './a.js': `${text}\nexport { read, write }` }, want],
    [`${name}, by who imports it`, `import { X, read } from './a.js'\nexport const f = () => { const before = read(); ${change}; return before + read() }`, { './a.js': `export const X = ['a', 'b']\nexport const read = () => ${reader}` }, want],
  ]
})

test('steady names: a list that changes is read as it stands', () => agrees(listed("Object.keys({ [X.join('|')]: 1 }) + `<${X.join()}>`", {
  'pushed to': "X.push('c')", 'an element stored': "X[0] = 'c'", 'a method in brackets': "X['push']('c')", 'handed on': "((list) => { list[0] = 'c' })(X)", 'another name': "const q = X; q[0] = 'c'",
  'held by a record': "const h = { X }; h.X[0] = 'c'", 'a callback given the list': "X.forEach((v, i, all) => { all[i] = 'c' })", 'a pattern stores into it': "[X[0]] = ['c']", 'emptied': 'X.length = 0', 'sorted': 'X.sort((a, b) => a < b ? 1 : -1)',
  'only read': "X.slice().push('c'); X.concat(['c']); for (const e of X) e.length",
})))

// (at level 0 alone: a pattern only the run knows brings its engine in, seconds of compiling above it)
test('steady names: a pattern is made of what its names hold then', () => agrees([
  ...listed("String(new RegExp(`^(?:${X.join('|')})$`).test('a')) + new RegExp('^(' + X.join('|') + ')$').test('c')", {
    'pushed to': "X.push('c')", 'a callback given the list': "X.forEach((v, i, all) => { all[i] = 'c' })", 'only read': "X.slice().push('c')",
  }),
  ['a condition not met', "let X = 'a', y = 0\nif (y) X = 'c'\nexport const f = () => new RegExp('^' + X + '$').test('a')"],
  ['a list given anew in a loop', "let X = ['a'], y = 1\nwhile (y--) { X = ['c'] }\nexport const f = () => new RegExp('^(' + X.join('|') + ')$').test('c')"],
  ['a parameter over a text', "const KEY = 'a', g = (KEY) => new RegExp(KEY).test('b')\nexport const f = () => g('b') + KEY"],
  ['a parameter over a list', "const L = ['a', 'b'], g = (L) => new RegExp('^(' + L.join('|') + ')$').test('c')\nexport const f = () => g(['c']) + L.join()"],
  ["another module's name", "import { j } from './a.js'\nexport function f() { return new RegExp(SEP).test('-') + j(1, 2) }\nlet SEP = 'x'", { './a.js': "const SEP = '-'\nexport const j = (a, b) => `${a}${SEP}${b}`" }, 'false1-2'],
], [0]))

test('steady names: a name bound anew is another one', () => agrees([
  ['a parameter over a text', "const KEY = 'a', g = (KEY) => Object.keys({ [KEY]: 1 })[0] + `${KEY}` + { a: 1, b: 2 }[KEY]\nexport const f = () => g('b') + KEY"],
  ['a local over a text', "const KEY = 'a', g = (x) => { let KEY = x; return Object.keys({ [KEY]: 1 })[0] }\nexport const f = () => g('b') + KEY"],
  ['a caught value over a text', "const KEY = 'a', g = () => { try { throw 'b' } catch (KEY) { return Object.keys({ [KEY]: 1 })[0] + `${KEY}` } }\nexport const f = () => g() + KEY"],
  ["a loop's name over a text", "const KEY = 'a', g = () => { let r = ''; for (const KEY of ['b', 'c']) r += Object.keys({ [KEY]: 1 })[0] + `${KEY}`; return r }\nexport const f = () => g() + KEY"],
  ['a parameter over a table', "const K = { A: 'a' }, g = (K) => Object.keys({ [K.A]: 1 })[0]\nexport const f = () => g({ A: 'b' }) + K.A"],
  ['a local over a table', "const K = { A: 'a' }, g = (x) => { const K = { A: x }; return Object.keys({ [K.A]: 1 })[0] }\nexport const f = () => g('b') + K.A"],
  ["a loop's name over a table", "const K = { A: 'a' }, g = () => { let r = ''; for (const K of [{ A: 'b' }, { A: 'c' }]) r += Object.keys({ [K.A]: 1 })[0]; return r }\nexport const f = () => g() + K.A"],
  ['a parameter over a list', "const L = ['a', 'b'], g = (L) => Object.keys({ [L.join('|')]: 1 })\nexport const f = () => g(['c']) + L.join()"],
  ["a class's member under a parameter", "const KEY = 'a', g = (KEY) => { class C { [KEY]() { return 1 } } return new C()[KEY]() }\nexport const f = () => g('b') + KEY"],
]))

test('steady names: a constant of one module is none of another\'s', () => {
  const a = { './a.js': "const SEP = '-'\nexport const j = (a, b) => `${a}${SEP}${b}`" }
  agrees([
    ['a variable of the name, below', "import { j } from './a.js'\nexport function f() { return `<${SEP}>` + Object.keys({ [SEP]: 1 }) + j(1, 2) }\nlet SEP = 'x'", a, '<x>x1-2'],
    ['a key', "import { j } from './a.js'\nexport function f() { return { '-': 1, x: 2 }[SEP] + j(1, 2) }\nlet SEP = 'x'", a, '21-2'],
    ['a function of the name', "import { j } from './a.js'\nexport function f() { return `<${SEP()}>` + j(1, 2) }\nfunction SEP() { return 'q' }", a, '<q>1-2'],
    ['an import of the name', "import { j } from './a.js'\nimport { SEP } from './b.js'\nexport function f() { return `<${SEP}>` + j(1, 2) }", { ...a, './b.js': "export let SEP = 'b'" }, '<b>1-2'],
    ["a third module's", "import { j } from './a.js'\nimport { g } from './c.js'\nexport function f() { return g() + j(1, 2) }", { ...a, './c.js': "export function g() { return `<${SEP}>` }\nlet SEP = 'c'" }, '<c>1-2'],
  ])
})

test('steady names: a `String` of the program\'s own is called for a key', () => agrees([
  ['a function', "function String(x) { return 'mine' + x }\nexport const f = () => Object.keys({ [String('a')]: 1 })[0]"],
  ['a Number', "const Number = (x) => x + 1\nexport const f = () => Object.keys({ [Number(4)]: 1 })[0]"],
  ['a parameter', "const g = (String) => Object.keys({ [String('a')]: 1 })[0]\nexport const f = () => g((x) => x + '!')"],
  ['below its reader', "export const f = () => Object.keys({ [String('a')]: 1 })[0]\nconst String = (x) => 'low' + x"],
  ['the builtins', "export const f = () => Object.keys({ [String(5)]: 1, [Number('7')]: 2, [String()]: 3, [!['']]: 4, [['l']]: 5 }).join()"],
]))
