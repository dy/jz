// The host's functions in a program (src/prepare/host-functions.js): called, held, handed on, exported
// and named through a namespace, one hears the arguments the source gives it and no other. Every
// program here runs under the host as well, whose engine says what was heard.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { levels, onWasi } from './_matrix.js'
import { compile, jz, wat } from './util.js'

// `h` as the program imports it, and what it heard
const host = () => {
  const heard = []
  return {
    heard,
    log: (...r) => { heard.push(r); return r.length },
    two(a, b) { heard.push([...arguments]); return b },
    tail: (a, ...rest) => { heard.push([a, rest]); return rest.length },
    or: (a, b = 7) => { heard.push([a, b]); return b },
    from() { return this.base },
    fail(x) { throw new Error('no ' + x) },
    base: 40, PI: 3,
  }
}
const text = (v) => JSON.stringify(v, (_, x) => x === undefined ? 'undefined' : typeof x === 'bigint' ? `${x}n` : typeof x === 'function' ? 'a function' : x)
// The body's answer and what the host heard, by Node.
const byHost = (body) => {
  const h = host()
  const f = new Function('h', `"use strict"; const { log, two, tail, or, from, fail, PI } = Object.fromEntries(Object.entries(h).map(([k, v]) => [k, typeof v === 'function' ? Object.defineProperty((...a) => v.apply(h, a), 'length', { value: v.length }) : v])); return (() => { ${body} })()`)
  return text([f(h), h.heard])
}
const HEAD = 'import { log, two, tail, or, from, fail, PI } from "h"\n'
const answers = (group, bodies, at = levels(0, 2, 3, 'size', 'speed')) => {
  const names = Object.keys(bodies), src = HEAD + names.map((n, i) => `export let run${i} = () => { ${bodies[n]} }`).join('\n')
  for (const optimize of at) {
    const h = host(), { exports } = jz(src, { optimize, imports: { h } })
    names.forEach((n, i) => { const got = exports[`run${i}`](); is(text([got, h.heard.splice(0)]), byHost(bodies[n]), `${group}, ${n} at ${optimize}`) })
  }
}

test('host functions: a call passes the arguments it writes', () => {
  answers('called', {
    'by one and by two': 'log(1); log(2, 3)',
    'by none': 'log(); log(1)',
    'an undefined it writes': 'log(undefined); log(1, undefined); log(1, 2, 3)',
    'fewer than it names': 'return [two(1), two(1, 2), two(1, 2, 3)].join()',
    'fewer than its rest': 'return tail(1) + tail(1, 2) + tail(1, 2, 3)',
    'its default': 'return or(1) + or(1, undefined) + or(1, 2)',
    'ten': 'log(1, 2, 3, 4, 5, 6, 7, 8, 9, 10); log(1)',
    'a spread': 'const a = [1, 2, 3]; log(...a); log(0, ...a, 4); log(...[]); return log(...[5, 6])',
    'three hundred': 'const a = []; for (let i = 0; i < 300; i++) a.push(i); return log(...a)',
    'by call and apply': 'log.call(null, 1, 2); log.apply(null, [3, 4]); const a = [5]; return log.apply(null, a)',
    'where it may be absent': 'log?.(1); return log?.(1, 2)',
    'of every kind': 'log(1.5, "s", "a longer string", true, null, undefined, [1, [2]], { a: 1 }); log(5n)',
    'its receiver': 'return from() + 2',
  })
  // (an Error of the host's is a host object, which a WASI module holds none of)
  if (!onWasi()) answers('called', { 'what it throws': 'try { fail(1) } catch (e) { return e.message }' })
})

test('host functions: one held as a value is a function like any other', () => {
  answers('held', {
    'by a walk': '[1, 2].forEach(log); return [5, 6].map(two).length',
    'by a name': 'const g = log; g(1); return g(1, 2) + g()',
    'by a parameter': 'const call = (k, a) => k(a); call(log, 7); return call(log, "s") + call(x => x, 1)',
    'by an object': 'const o = { log, k: two }; o.log(1, 2); return o.k(3, 4)',
    'by an array': 'const fs = [log, two]; let n = 0; for (const f of fs) n += f(1, 2); return n',
    'by a choice': 'const pick = (c) => c ? log : x => x; return pick(true)(4, 5) + pick(false)(6)',
    'bound': 'const g = log.bind(null, 1); g(2); return g()',
    'one function, whatever holds it': 'const a = log, b = log; return [a === b, a === log, a === two, log == null, typeof log, !log].join()',
    'every kind through it': 'const g = log; g(1.5, "a longer string", true, null, undefined, [1, [2]], { a: 1 }); g(6n, 9007199254740993n)',
    'its receiver': 'const g = from; return [0].map(g)[0]',
    'its length': 'return [log.length, two.length, tail.length, or.length].join()',
  })
  if (!onWasi()) answers('held', { 'what it throws': 'const g = fail; try { g("x") } catch (e) { return e.message }' })
  // (level 0 calls a held function through the table, eight arguments at the most)
  answers('held', { 'past eight arguments': 'const g = log; return g(1, 2, 3, 4, 5, 6, 7, 8, 9, 10)' }, levels(2, 3, 'size', 'speed'))
})

test('host functions: a local of the name is not the host\'s', () => {
  answers('shadowed', {
    'a parameter': 'const g = (log) => log(3); return g(x => x * 2)',
    'a block\'s own': '{ let log = (x) => x + 1; log(1) } log(9)',
    'one written': 'let two = 1; two = two + 1; return two',
  })
  throws(() => compile(`${HEAD}export let f = () => { log = 5 }`, { imports: { h: host() } }), /const 'log'/, 'an import takes no value')
  throws(() => compile(`${HEAD}export let f = () => { PI = 5 }`, { imports: { h: host() } }), /const 'PI'/, 'nor does a number')
})

test('host functions: exported, by every spelling', () => {
  for (const [src, names] of [
    ['import { log, two as t, PI } from "h"; export { log, t as two, PI }', ['log', 'two', 'PI']],
    ['export { log, two, PI } from "h"', ['log', 'two', 'PI']],
    ['export { log as two, two as log, PI as n } from "h"', ['two', 'log', 'n']],
    ['export * from "h"', ['log', 'two', 'PI']],
    ['import { log } from "h"; const g = log; export { g }; export const k = log; export default log', ['g', 'k', 'default']],
  ]) {
    const h = host(), own = { log: h.log, two: h.two, PI: h.PI }, { exports } = jz(src, { imports: { h: own } })
    is(Object.keys(exports).sort(), names.slice().sort(), src)
    for (const n of names) if (typeof exports[n] === 'function') {
      exports[n](1, 'a longer string', [2]); exports[n]()
      is(h.heard.splice(0), [[1, 'a longer string', [2]], []], `${n} of ${src}`)
    } else is(exports[n], 3, `${n} of ${src}`)
  }
  is(jz('export * as ns from "h"', { imports: { h: { PI: 3, log: () => 5 } } }).exports.ns.PI, 3, 'as a namespace')
  throws(() => compile('export { nope } from "h"', { imports: { h: host() } }), /'nope' not declared/)
  throws(() => compile('export { x } from "nowhere"'), /Unknown module 'nowhere'/)
  throws(() => compile('export * from "nowhere"'), /unknown module/)
})

test('host functions: a builtin exported under a name it is held by', () => {
  const { exports } = jz(`import { sin, PI } from "math"; const f = Math.max, p = parseInt, { cos, E } = Math
    export { sin, PI, f as max, p, cos, E }; export { sqrt } from "math"`)
  is([exports.sin(0), exports.PI, exports.max(1, 5), exports.p('12px'), exports.cos(0), exports.E, exports.sqrt(16)],
    [0, Math.PI, 5, 12, 1, Math.E, 4])
  throws(() => compile('export * from "math"'), /name the exports/)
})

test('host functions: a namespace of the host\'s module', () => {
  const run = (body, h = host()) => [jz(`import * as h from "h"\nexport let f = (k) => { ${body} }`, { imports: { h } }).exports.f('log'), h.heard]
  is(run('return h.log(1, 2) + h.PI'), [5, [[1, 2]]])
  is(run('const g = h.log; [4].forEach(h.log); return g(1) + h["log"](1, 2)'), [3, [[4, 0, [4]], [1], [1, 2]]])
  is(run('return h[k](1, 2)'), [2, [[1, 2]]])
  is(run('return [Object.keys(h).join(), h.nope]', { b: 2, a: () => 1 }), [['a,b', undefined], undefined])
  is(run('const read = (o) => o.PI; return read(h)')[0], 3)
})

test('host functions: a bundled module\'s are its own', () => {
  const heard = [], h = { log: (...r) => { heard.push(['h', ...r]) }, PI: 3 }, k = { log: (...r) => { heard.push(['k', ...r]) } }
  const run = (src, modules) => { jz(src, { imports: { h, k }, modules }).exports.f(); return heard.splice(0) }
  is(run('import { log } from "h"; import { g } from "./d.js"; export let f = () => { log(1); g(); [3].map(log) }',
    { './d.js': 'import { log } from "k"; export let g = () => { log(2); [4].map(log) }' }), [['h', 1], ['k', 2], ['k', 4, 0, [4]], ['h', 3, 0, [3]]], 'two hosts, one name')
  is(run('import { g } from "./d.js"; const log = x => x + 1; export let f = () => { g(); return log(1) }',
    { './d.js': 'import { log } from "h"; export let g = () => log(2)' }), [['h', 2]], 'the importer\'s own function of the name')
  const deps = { './d.js': 'export { log as q, PI as p } from "h"; import { log } from "k"; export { log }', './all.js': 'export * from "h"' }
  is(run('import { q, p, log } from "./d.js"; import * as all from "./all.js"; export let f = () => { q(p); log(p); [1].map(q); all.log(all.PI) }', deps),
    [['h', 3], ['k', 3], ['h', 1, 0, [1]], ['h', 3]], 'exported by it')
})

test('host functions: a specification with its parameters stated keeps one signature', () => {
  const heard = [], two = function (...r) { heard.push(r); return 1 }
  const src = 'import { two } from "h"; export let f = () => { two(1); [7].forEach(two); two(...[4]); return two(1, 2) + 1 }'
  const { exports } = jz(src, { imports: { h: { two: { params: 2, returns: 'number', fn: two } } } })
  is([exports.f(), heard], [2, [[1, undefined], [7, 0], [4, undefined], [1, 2]]])
  const imported = (src, imports) => WebAssembly.Module.imports(new WebAssembly.Module(compile(src, { imports }))).map(i => `${i.module}.${i.name}`)
  is(imported(src, { h: { two: { params: 2 } } }), ['h.two'], 'one import, of that many')
  is(imported('import { two, log } from "h"; export let f = () => { two(1) }', { h: host() }), ['h.two'], 'none for a function nothing calls')
  is(imported('import { two } from "h"; export let f = () => { two(1); two(1, 2) }', { h: host() }), ['h.two', 'h.two'], 'a signature for each count of arguments')
  is(imported('import { two } from "h"; export let f = () => { [1].map(two) }', { h: host() }), ['h....two'], 'the list a held one takes')
})

// A function stated to return a number hands back the bits of one; a word is taken of the number.
test('host functions: a number returned, asked for its word', () => {
  const long = 'let z = 0; for (let q = 0; q < 5; q++) { z = z * 3 + q | 0; z ^= z >>> 5 }'   // (past the inliner)
  for (const body of ['return two(1, 2) | 0', 'let a = two(1, 2); return a | 0', 'let a = 0; a = two(1, 2); return (a | 0) + (a >>> 3)', 'g = two(1, 2); return (g | 0) + (g ^ 5)',
    `const h = (p) => { ${long} return two(p, z) }; return (h(1) | 0) + (h(2) ^ 5)`, `const h = (p) => { ${long} return (p | 0) ^ z }; return h(two(1, 2)) + h(5)`])
    for (const optimize of levels(0, 2, 'size', 'speed')) for (const value of [1, 1.5, 4294967295, -0, NaN, Infinity, 1e10]) {
      const program = (head) => `${head}; let g = 0; ${head ? 'export let f =' : 'return'} () => { ${body} }`
      is(jz(program('import { two } from "h"'), { optimize, imports: { h: { two: { params: 2, returns: 'number', fn: () => value } } } }).exports.f(),
        new Function('two', program(''))(() => value)(), `${optimize}: ${value}: ${body.slice(-40)}`)
    }
})

// A module whose code reads no memory is handed values all the same.
test('host functions: a module that only hands a value on takes any', () => {
  const h = host(), values = [1, 'abc', 'a longer string', [1, 'two', [3]], { a: { b: 1 } }, new Float64Array([1, 2]), true, null, undefined]
  const { echo, pass, all } = jz('import { log } from "h"; export let echo = x => x, pass = x => log(x), all = (...r) => r', { imports: { h } }).exports
  for (const v of values) { is(echo(v), v); pass(v) }
  is(h.heard, values.map(v => [v]))
  is(all(...values), values)
  for (const f of ['x => x', 'x => { return x }', 'x => { const y = x; return y }', '(x, y) => y ? x : null'])
    ok(compile(`export let f = ${f}`, { optimize: 2, host: 'js' }).length < 280, `${f}: for the bytes of a memory, and no copy for a typed array's kind`)
})

// The host's `performance.now` calls nothing back, whatever name the program gives it: an array of a
// fixed length that `main` alone uses stays one static block across the call. Of any other of the
// host's functions no one knows that.
test('host functions: one under a standard global\'s name is that global, however it is imported', () => {
  const main = (head, now) => {
    const src = `${head}; export let main = () => { const a = new Float64Array(64), t = ${now}(); for (let i = 0; i < 64; i++) a[i] = i * t; let s = 0; for (let i = 0; i < 64; i++) s += a[i]; return s }`
    const text = wat(src, { optimize: 2, imports: { performance: { now: () => 1 }, env: { now: () => 1 } } }), at = text.indexOf('(func $main')
    return text.slice(at, text.indexOf('(func ', at + 6)).includes('call $__alloc')
  }
  is(main('', 'performance.now'), false, 'a member of the global')
  is(main('import { now } from "performance"', 'now'), false, 'by its name')
  is(main('import { now as clock } from "performance"', 'clock'), false, 'by another')
  is(main('import * as p from "performance"', 'p.now'), false, 'of the namespace')
  is(main('import { now } from "env"', 'now'), true, 'another host\'s `now`')
})

// While it runs a host function may call an export back, handed nothing itself: what the export
// allocates and the module keeps outlives the frame, or the round, that called the host.
test('host functions: what an export it calls back makes the module keep stays, whatever the call hands on', () => {
  const uses = {
    'a call': 'const t = "a" + k; let s = t.length; for (let i = 0; i < 40; i++) { cb(); s += kept.length } return s',
    'a round': 'let s = 0; for (let i = 0; i < 40; i++) { const t = "a" + i + k; cb(); s += t.length + kept.length } return s',
    'a function between': 'const t = "a" + k; let s = t.length; for (let i = 0; i < 40; i++) { via(); s += kept.length } return s',
    'a function held': 'const t = "a" + k; let s = t.length; [1, 2, 3, 4, 5, 6, 7, 8, 9].forEach(cb); return s + kept.length',
  }
  for (const [name, body] of Object.entries(uses)) {
    const src = `import { cb } from "h"
let kept = [3, 2, 9]
const via = () => { cb(); cb() }
export let grow = () => { kept.push(kept.length); return 2 }
export let f = (k) => { ${body} }
export let sum = () => { let s = 0; for (let i = 0; i < kept.length; i++) s = s * 3 % 1000003 + kept[i]; return s }`
    const run = (of) => { let m; const h = { cb: () => m.grow() }; m = of(h); return [m.f(1), m.f(2), m.sum()] }
    const want = run(h => new Function('cb', `${src.replace(/import.*\n/, '').replace(/export /g, '')}\nreturn { grow, f, sum }`)(h.cb))
    for (const optimize of [0, 1, 2, 3, 'size', 'speed']) is(run(h => jz(src, { optimize, imports: { h } }).exports), want, `${name} at ${optimize}`)
  }
})
