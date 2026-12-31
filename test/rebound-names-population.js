// A name that holds an object, a list, an instance, a Map, bytes or a function, given a value of another kind or of another
// layout by every way of assigning, a sum and a step among them, by a function that stands above its declaration or below
// it, then read as what it was. And a literal whose keys only the run knows, read by a pattern and by a name. Each in the
// program's own text and in a module of its own.
//
// The layout was kept by the name as each assignment was met: a sum said nothing, a function of an imported module above the
// declaration spoke of a name nobody read, a spread's own keys were left out, and the reader took a field of the first
// layout off a text, a number or another object.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const FIRST = {
  'an object': "{ K: 'a', L: 2 }", 'a list': "['a', 'b']", 'an instance': 'new P(4)', 'a Map': "new Map([['K', 1]])", 'bytes': 'new Uint8Array([7, 8])', 'a function': '(y) => y + 1',
}
const THEN = {
  'the same layout': "{ K: 'c', L: 3 }", 'another order': "{ L: 3, K: 'c' }", 'fewer fields': '{ L: 3 }', 'more fields': "{ J: 1, K: 'c', L: 3 }", 'a text': "'a longer text of its own'", 'a number': '5.5', 'null': 'null',
  'a list': "['c', 'd', 'e']", 'an instance': 'new P(5)', 'another instance': 'new Q(6)', 'a function': '(y) => y + 2', 'a call': 'mk(3)', 'a BigInt': '5n',
}
const WAYS = {
  'assigned': 'X = W', 'by a pattern': '[X] = [W]', "by an object's pattern": '({ a: X } = { a: W })', 'by a default': '[X = W] = []', 'by a loop head': 'for (X of [W]) ;', 'in a condition': 'if (x) X = W',
  'by a conditional': 'x ? X = W : 0', 'by a chain': 'let q = X = W', 'in a callback': '[1].forEach(() => { X = W })', 'by a comma': 'q9 = 1, X = W',
}
const COMPOUND = {
  'a sum': "X += '!'", 'a sum of a number': 'X += 1', 'a difference': 'X -= 1', 'a product': 'X *= 2', 'a power': 'X **= 2', 'a remainder': 'X %= 3', 'a quotient': 'X /= 2', 'a step': 'X++', 'a step ahead': '--X', 'bits': 'X |= 5',
  'a shift': 'X >>>= 1', 'a sum with itself': 'X += X', 'a coalescing': "X ??= 'text'", 'an or': "X ||= 'text'", 'an and': "X &&= 'text'",
}
const READS = {
  'a field': "(X?.K) + ',' + (X?.L)", 'a method': 'typeof X?.go + typeof X?.push', 'an element': "String(X?.[0]) + ',' + X?.length", 'a key of it': "String(X?.['K'])", 'size': 'String(X?.size)',
  'a store': "(() => { try { X.K = 9; return String(X.K) } catch (e) { return 'T' } })() + String(X?.K)",
}
const AT = {
  'its writer below': (d, r, w) => `${d}\nconst write = (x) => { ${w} }\nconst read = () => ${r}`, 'its writer above': (d, r, w) => `const write = (x) => { ${w} }\nconst read = () => ${r}\n${d}`,
  'functions': (d, r, w) => `${d}\nfunction read() { return ${r} }\nfunction write(x) { ${w} }`,
  'at the start': (d, r, w) => `${d}\nlet first = String(${r})\n{ const x = 1; ${w} }\nconst read = () => { const a = first; first = String(${r}); return a }\nconst write = () => 0`,
}
// what a program names of these stands ahead of it
const MAKERS = {
  P: 'class P { constructor(v) { this.K = v; this.L = v * 2 } go() { return this.K } }', Q: 'class Q { constructor(v) { this.J = 0; this.K = v } }', mk: 'const mk = (n) => n > 1 ? { M: 1, K: n, L: 0 } : 7', q9: 'let q9 = 0',
}
const whole = (text, f) => `${Object.keys(MAKERS).filter(m => new RegExp(`\\b${m}\\b`).test(text)).map(m => MAKERS[m] + '\n').join('')}${text}\nexport const f = () => { ${f} }`

const GRID = []
for (const [first, value] of Object.entries(FIRST)) for (const [read, reader] of Object.entries(READS)) for (const [at, laid] of Object.entries(AT)) {
  const add = (way, then, change) => {
    const sides = [first, read, at, way, then]
    GRID.push({ name: sides.join(', '), sides, args: [[]], src: whole(laid(`let X = ${value}`, reader, change), "const before = String(read()); write(1); return before + '|' + String(read())") })
  }
  // (a function's text is the engine's own)
  for (const [way, change] of Object.entries(COMPOUND)) if (first !== 'a function' || !way.startsWith('a sum')) add(way, '', change)
  for (const [then, anew] of Object.entries(THEN)) for (const [way, change] of Object.entries(WAYS)) add(way, then, change.replace(/\bW\b/g, () => /^[{(]/.test(anew) ? `(${anew})` : anew))
}

// a literal, by a spread of `o` and the key `k` among its own
const LITERALS = {
  'a spread ahead': '{ ...o, K: 1, L: 2 }', 'a spread behind': '{ K: 1, L: 2, ...o }', 'a spread between': '{ K: 1, ...o, L: 2 }', 'a spread alone': '{ ...o }', 'two spreads': '{ ...{ K: 1, L: 2 }, ...o }',
  'a spread of a literal': '{ ...{ J: 0 }, K: 1, L: 2 }', 'a spread of a choice': '{ ...(o.x > 7 ? o : null), K: 1, L: 2 }', 'a key of the run ahead': '{ [k]: 5, K: 1, L: 2 }', 'a key of the run behind': '{ K: 1, L: 2, [k]: 5 }',
  'a getter ahead': '{ get J() { return 0 }, K: 1, L: 2 }', 'a getter of the name': '{ J: 0, get K() { return 1 }, L: 2 }', 'a key twice': '{ K: 0, J: 0, L: 2, K: 1 }', 'a number ahead': '{ 5: 0, K: 1, L: 2 }',
  'no prototype': '{ __proto__: null, K: 1, L: 2 }', 'a method ahead': '{ J() { return 0 }, K: 1, L: 2 }', 'every key written': '{ J: 0, K: 1, L: 2 }', 'assigned': 'Object.assign({}, o, { K: 1, L: 2 })',
}
const two = (a, b) => `JSON.stringify(${a}) + ',' + JSON.stringify(${b})`
const TAKEN = {
  'by a pattern': ['const { K, L } = V', two('K', 'L')], 'by a rest': ['const { K, ...r } = V', two('K', 'r')], 'by an assigned pattern': ['let K, L; ({ K, L } = V)', two('K', 'L')], 'by an assigned rest': ['let K, r; ({ K, ...r } = V)', two('K', 'r')],
  'by defaults': ['const { K = 9, M = 7 } = V', two('K', 'M')], 'by an inner pattern': ['const { a: { K, L } } = { a: V }', two('K', 'L')], 'by a loop': ["let s = ''; for (const { K, L } of [V, V]) s += " + two('K', 'L'), 's'],
  'by a parameter': [`const g = ({ K, L }) => ${two('K', 'L')}`, 'g(V)'], 'by a name': ['const X = V', two('X.K', 'X')], 'by a name given it later': ['let X; X = V', two('X.L', 'X')],
  'by a name given another': [`let X; const read = () => ${two('X.K', 'X.L')}; X = V; const a = read(); X = { K: 3, L: 4 }`, 'a + read()'], 'by a store': ['const X = V; X.K = 5; X.L += 1', two('X', '0')],
}
const OBJECTS = ['{ x: 7, y: 8 }', '{ L: 7, x: 8 }', `JSON.parse('{"y":3,"K":4}')`, '{ K: 9 }'], KEYS = ['z', 'K', 'q', 'L']
const STANDS = {
  'in a function of two calls': (d, r) => `const g0 = (o, k) => { ${d}; return ${r} }\nexport const f = () => ${OBJECTS.map((o, i) => `g0(${o}, '${KEYS[i]}')`).join(" + ';' + ")}`,
  'in a function called once': (d, r) => `const g0 = (o, k) => { ${d}; return ${r} }\nexport const f = () => g0(${OBJECTS[0]}, 'z')`,
  'at the start': (d, r) => `const o = ${OBJECTS[2]}, k = 'z'\nlet out = ''\n{ ${d}; out = ${r} }\nexport const f = () => out`,
}
const HELD = []
for (const [literal, value] of Object.entries(LITERALS)) for (const [taken, [decl, read]] of Object.entries(TAKEN)) for (const [stands, laid] of Object.entries(STANDS)) {
  const sides = [literal, taken, stands], put = (text) => text.replace(/\bV\b/g, () => value)
  HELD.push({ name: sides.join(', '), sides, args: [[]], src: laid(put(decl), put(read)) })
}

const CONFIGS = [0, 'speed'], opts = { _open: false }, OWN = ['X', 'read', 'write', 'first', 'P', 'Q', 'mk', 'q9', 'g0', 'out', 'o', 'k']
// each program in the program's own text, in a function's body, and one module of them all, its answers handed out
const local = (src) => src.replace(/^([\s\S]*)\nexport const f = \(\) => \{ (.*) \}$/, 'export const f = () => {\n$1\n$2 }')
const everywhere = (label, all) => {
  const names = new RegExp(`\\b(${[...OWN, 'f'].join('|')})\\b`, 'g'), inside = all.map(p => ({ ...p, src: local(p.src) })).filter((p, i) => p.src !== all[i].src)
  population(`${label}, in the program`, all, { configs: CONFIGS, own: OWN, chunk: 150, opts })
  if (inside.length) population(`${label}, in a function`, inside, { configs: CONFIGS, own: OWN, chunk: 150, opts })
  population(`${label}, in a module`, all.map((p, i) => ({ ...p, node: p.src, src: `import { f${i} } from 'all'\nexport const f = () => f${i}()` })),
    { configs: CONFIGS, own: OWN, opts: { ...opts, modules: { all: all.map((p, i) => p.src.replace(names, `$1${i}`)).join('\n') } } })
}

test(sampled('rebound names: a name given a value of another kind or layout'), () => everywhere('a name given another value', everyPair(GRID)))
test(sampled('rebound names: a literal whose keys only the run knows'), () => everywhere('a literal', everyPair(HELD)))
