// A name of the module that holds a text, a list of texts or a table of scalars, changed in every way the language has, and
// read by what may know it ahead of the run: a pattern of `new RegExp`, a computed key, a member by its name, a template
// (src/prepare/steady.js, src/prepare/literals.js). Each program reads it, changes it and reads it again: in the
// program's own text, in a function's body, in a module of its own, and changed there by who imports it.
//
// A census of the writes was kept for the program's own text, by a list of the ways to write: a list changed by a
// callback's third argument, a pattern, a method in brackets, or by any way in another module, was read as first written.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// what the name holds, what it is given anew, and its reads
const VALUES = {
  text: ["'a'", "'c'", {
    'a pattern': "String(new RegExp('^' + X + '$').test('a')) + new RegExp('^' + X + '$').test('c')", 'a key': 'Object.keys({ [X]: 1, z: 2 }).join()', 'a member': 'String({ a: 1, c: 2 }[X])', 'a template': '`<${X}>`',
  }],
  list: ["['a', 'b']", "['c', 'd']", {
    'a pattern': "String(new RegExp('^(' + X.join('|') + ')$').test('a')) + new RegExp(`^(?:${X.join('|')})$`).test('c')", 'a key': 'Object.keys({ [X[0]]: 1, z: 2 }).join()', 'a template': '`<${X.join()}>`', 'an element': 'X[0] + X.length + X.indexOf("c")',
  }],
  table: ["{ K: 'a', L: 2 }", "{ K: 'c', L: 3 }", {
    'a pattern': "String(new RegExp('^' + X.K + '$').test('a'))", 'a key': 'Object.keys({ [X.K]: 1, z: 2 }).join()', 'a member': 'String({ a: 1, c: 2 }[X.K]) + [5, 6, 7, 8][X.L]', 'a template': '`<${X.K}${X.L}>`',
  }],
}
// the name given W anew: `x` is the text 'c'
const GIVEN = {
  'not at all': 'x', 'assigned': 'X = W', 'in a condition': 'if (x) X = W', 'in a condition not met': 'if (!x) X = W', 'in an arm not taken': 'x ? 0 : X = W', 'in a loop that does not run': 'for (; !x;) X = W',
  'behind a test': '!x && (X = W)', 'ahead of a throw': 'try { null.y.z; X = W } catch {}', 'in a switch': "switch (x) { case 'q': X = W }", 'by a pattern': '[X] = [W]', "by a pattern's default": '[X = W] = []',
  "by an object's pattern": '({ a: X } = { a: W })', 'by a shorthand': '({ X } = { X: W })', 'by a loop head': 'for (X of [W]) ;', 'by a loop over keys': 'for (X in { c: 1 }) ;', 'in a callback': '[1].forEach(() => { X = W })',
  'by a logical assignment': 'X &&= W', 'by a nullish assignment': 'X ??= W', 'by a chain': 'let q = X = W', 'by a compound assignment': 'X += W',
}
// what the name holds, changed
const CHANGED = {
  list: {
    'an element stored': 'X[0] = x', 'an element by a compound assignment': 'X[0] += x', 'pushed to': 'X.push(x)', 'shortened': 'X.length = 1', 'shortened by a step': 'X.length--', 'by a method in brackets': "X['push'](x)", 'by call': 'X.push.call(X, x)',
    'by apply': 'Array.prototype.push.apply(X, [x])', 'handed on': '((list, y) => { list[0] = y })(X, x)', 'by another name': 'const q = X; q[0] = x', 'held by a record': 'const h = { list: X }; h.list[0] = x', 'held by a list': 'const h = [X]; h[0][0] = x',
    'chosen': '(x ? X : [])[0] = x', 'by a pattern': '[X[0]] = [x]', "by an object's pattern": '({ a: X[0] } = { a: x })', 'by a loop head': 'for (X[0] of [x]) ;', "by a callback's third argument": 'X.forEach((v, i, all) => { all[0] = x })',
    'by a callback of a name': 'const cb = (v, i, all) => { all[0] = x; return v }; X.map(cb)', 'by Object.assign': 'Object.assign(X, [x])', 'sorted': 'X.sort((a, b) => a < b ? 1 : -1)', 'reversed': 'X.reverse()', 'filled': 'X.fill(x)', 'spliced': 'X.splice(0, 1, x)',
    'handed back': 'const g = () => X; g()[0] = x', 'thrown': 'try { throw X } catch (e) { e[0] = x }', "a parameter's default": '((l = X) => { l[0] = x })()', 'by a getter': 'const o = { get l() { return X } }; o.l[0] = x', 'renamed by a pattern': 'const { X: r } = { X }; r[0] = x',
    'only read': 'X.slice().push(x); X.concat([x]); [...X].push(x); for (const e of X) e.length',
  },
  table: {
    'a field stored': 'X.K = x', 'a field in brackets': "X['K'] = x", 'a field by a key of the run': "const k = x === 'c' ? 'K' : 'L'; X[k] = x", 'a field by a compound assignment': 'X.K += x', 'a step': 'X.L++', 'removed': 'delete X.K; X.K = x',
    'by Object.assign': 'Object.assign(X, { K: x })', 'handed on': '((o, y) => { o.K = y })(X, x)', 'by another name': 'const q = X; q.K = x', 'held by a record': 'const h = { o: X }; h.o.K = x', 'held by a list': 'const h = [X]; h[0].K = x',
    'chosen': '(x ? X : {}).K = x', 'by a pattern': '[X.K] = [x]', "by an object's pattern": '({ a: X.K } = { a: x })', 'by a loop head': 'for (X.K of [x]) ;', 'by a loop over keys': 'for (X.K in { c: 1 }) ;', 'handed back': 'const g = () => X; g().K = x',
    "a parameter's default": '((o = X) => { o.K = x })()', 'by a logical assignment': 'X.K &&= x', 'defined': "Object.defineProperty(X, 'K', { value: x, writable: true, enumerable: true, configurable: true })",
    'only read': 'X.K.length; Object.keys(X).length; ({ ...X }).K = x',
  },
}
const DECLARED = { 'let': 'let X = V', 'var': 'var X = V', 'let, given later': 'let X\nX = V', 'const': 'const X = V' }
const AT = {
  'its reader below': (d, r, w) => `${d}\nconst read = () => ${r}\nconst write = (x) => { ${w} }`, 'its reader above': (d, r, w) => `const read = () => ${r}\n${d}\nconst write = (x) => { ${w} }`,
  'a function its reader': (d, r, w) => `${d}\nconst write = (x) => { ${w} }\nfunction read() { return ${r} }`, 'changed at the start': (d, r, w) => `${d}\n{ const x = 'c'; ${w} }\nconst read = () => ${r}\nconst write = () => 0`,
}
const OWN = ['X', 'read', 'write'], ASK = "const before = read(); write('c'); return before + '|' + read()"

const GRID = [], IMPORTED = []
for (const [kind, [value, anew, reads]] of Object.entries(VALUES)) for (const [how, declared] of Object.entries(DECLARED)) for (const [read, reader] of Object.entries(reads)) {
  const put = (text) => text.replace(/\bV\b/g, value).replace(/\bW\b/g, anew), ways = Object.entries({ ...(how !== 'const' && GIVEN), ...CHANGED[kind] })
  for (const [way, change] of ways) for (const [at, laid] of Object.entries(AT)) {
    const sides = [`a ${kind}, ${read}`, how, way, at]
    GRID.push({ name: sides.join(', '), sides, args: [[]], src: `${laid(put(declared), reader, put(change))}\nexport const f = () => { ${ASK} }` })
  }
  for (const [way, change] of Object.entries(CHANGED[kind] ?? {})) IMPORTED.push({
    sides: [`a ${kind}, ${read}`, how, way], module: `${put(declared).replace(/^(let|var|const)/, 'export $1')}\nexport const read = () => ${reader}`, change: `const write = (x) => { ${change} }` })
}
const PROGRAMS = everyPair(GRID), CONFIGS = [0, 'speed'], opts = { _open: false }

test(sampled('steady names: a name read, changed and read again'), () => {
  population('in the program', PROGRAMS, { configs: CONFIGS, own: OWN, chunk: 150, opts })
  population('in a function', PROGRAMS.map(p => ({ ...p, src: p.src.replace(/^([\s\S]*)\nexport const f = \(\) => \{ (.*) \}$/, 'export const f = () => {\n$1\n$2 }') })), { configs: CONFIGS, own: OWN, chunk: 150, opts })
})

// the programs of one module: each's names numbered, its answer `f` handed out
const numbered = (text, i) => text.replace(/\b(X|read|write|f)\b/g, `$1${i}`)
test(sampled('steady names: a name of a module read, changed and read again'), () => {
  population('in a module', PROGRAMS.map((p, i) => ({ ...p, node: p.src, src: `import { f${i} } from 'all'\nexport const f = () => f${i}()` })),
    { configs: CONFIGS, own: OWN, opts: { ...opts, modules: { all: PROGRAMS.map((p, i) => numbered(p.src, i)).join('\n') } } })
  const all = everyPair(IMPORTED)
  population('changed by who imports it', all.map((p, i) => ({
    name: p.sides.join(', '), args: [[]], node: `${p.module}\n${p.change}\nexport const f = () => { ${ASK} }`, src: `import { X${i}, read${i} } from 'all'\n${numbered(p.change, i)}\nexport const f = () => { ${numbered(ASK, i)} }`,
  })), { configs: CONFIGS, own: OWN, opts: { ...opts, modules: { all: all.map((p, i) => numbered(p.module, i)).join('\n') } } })
})
