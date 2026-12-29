// A population of functions by the way the program has them run and the way it holds them.
//
// The summary answers what the program runs (summary/index.js `reached`), and the plan leaves a
// function or a closure it never reached a trap for a body (compile/plan/unreached.js): a way to
// run one that the summary does not follow stops the program there, where before it only cost the
// function its kinds. So every way is asked: a call by each of its forms, a builtin's callback, an
// accessor by each read that runs it, what the language calls of its own (a conversion, an
// iterator, a thenable), a promise's handlers; through each holder a function can be taken out of
// (a binding, an array, a field, a Map, a factory, a class's member, a default, a throw, ...).
// Node answers beside.
import test from 'tst'
import { levels, onKernel } from './_matrix.js'
import { is } from 'tst/assert.js'
import { jz } from './util.js'
import { sample, sampled } from './_population.js'

// The holder: the statements that put the function there, and the expression that names it.
const HOLD = {
  arrow: (fn) => ['', `(${fn})`],
  name: (fn) => [`const h = ${fn}`, 'h'],
  list: (fn) => [`const hs = [${fn}, () => 0]`, 'hs[0]'],
  field: (fn) => [`const t = { h: ${fn}, z: 1 }`, 't.h'],
  added: (fn) => [`const t = { z: 1 }; t.h = ${fn}`, 't.h'],
  key: (fn) => [`const t = {}; for (const k of ['p', 'q']) t[k] = ${fn}`, "t['q']"],
  map: (fn) => [`const m = new Map([['h', ${fn}]])`, "m.get('h')"],
  made: (fn) => [`const mk = () => ${fn}`, 'mk()'],
  picked: (fn) => [`const h = [1].length ? ${fn} : () => 0`, 'h'],
  late: (fn) => [`let h; const set = () => { h = ${fn} }; set()`, 'h'],
  passed: (fn) => ['const id = (q) => q; const id2 = (q) => id(q)', `id2(${fn})`],
  destructured: (fn) => [`const { h = ${fn} } = {}`, 'h'],
  member: (fn) => [`class H { constructor() { this.h = ${fn} } get g() { return this.h } }\nconst held = new H()`, 'held.g'],
  staticField: (fn) => [`class H { static h = ${fn} }`, 'H.h'],
  missing: (fn) => [`const give = (q = ${fn}) => q`, 'give()'],
  thrown: (fn) => [`let h; try { throw ${fn} } catch (e) { h = e }`, 'h'],
  yielded: (fn) => [`function* g() { const q = ${fn}; yield q }\nconst [h] = g()`, 'h'],
  spread: (fn) => [`const a = [...[${fn}]], [h] = a`, 'h'],
  bound: (fn) => [`const h = (${fn}).bind(null)`, 'h'],
}
// What runs it: the function's text, and the program from its holder on (`$` its name; `@` where the holder stands, first unless it is said).
const RUN = {
  call: ['(a) => a + 1', 'return $(4)'], callMethod: ['(a) => a + 1', 'return $.call(null, 4)'], apply: ['(a) => a + 1', 'return $.apply(null, [4])'],
  spreadCall: ['(a, b) => a + b', 'return $(...[4, 5])'], optional: ['(a) => a + 1', 'return $?.(4)'], curried: ['(a) => (b) => a + b', 'return $(1)(2)'],
  recursive: ['(n) => n > 0 ? n : 0', 'const go = (k, f) => k === 0 ? f(k) : go(k - 1, f) + f(k); return go(3, $)'], tag: ['(q, v) => q[0] + v', 'const w = $; return w`x${5}`'],
  constructed: ['(a) => a + 1', 'class C { constructor(f) { this.f = f } run() { return this.f(4) } }\nreturn new C($).run()'], logical: ['() => 3', 'let z = null; z ??= $(); return z && $()'],
  map: ['(a) => a * 2', 'return [1, 2].map($).join()'], filter: ['(a) => a > 1', 'return [1, 2].filter($).join()'], sort: ['(a, b) => b - a', 'return [1, 3, 2].sort($).join()'],
  toSorted: ['(a, b) => b - a', 'return [1, 3, 2].toSorted($).join()'], reduce: ['(a, b) => a + b', 'return [1, 2, 3].reduce($, 0)'], find: ['(a) => a > 1', 'return [1, 2].find($)'],
  flatMap: ['(a) => [a, a]', 'return [1, 2].flatMap($).join()'], from: ['(a, i) => i * 2', 'return Array.from({ length: 3 }, $).join()'], some: ['(a) => a > 1', 'return [1, 2].some($)'],
  typedMap: ['(a) => a * 2', 'return new Float64Array([1, 2]).map($).join()'], typedSort: ['(a, b) => b - a', 'return new Float64Array([1, 3, 2]).sort($).join()'],
  typedFrom: ['(a) => a * 2', 'return Int32Array.from([1, 2], $).join()'], groupBy: ["(a) => a % 2 ? 'o' : 'e'", 'return Object.keys(Object.groupBy([1, 2, 3], $)).join()'],
  mapEach: ['(v, k) => { s += k + v }', "let s = ''; @; new Map([['a', 1]]).forEach($); return s"], setEach: ['(v) => { s += v }', "let s = ''; @; new Set([1, 2]).forEach($); return s"],
  iteratorMap: ['(a) => a * 2', 'function* it() { yield 1; yield 2 }\nreturn [...it().map($)].join()'],
  replace: ['(m) => m + m', "return 'abc'.replace('b', $)"], replaceRegex: ['(m) => m + m', "return 'abcb'.replace(/b/g, $)"], replaceAll: ['(m) => m + m', "return 'abcb'.replaceAll('b', $)"],
  reviver: ["(k, v) => typeof v === 'number' ? v + 1 : v", "return JSON.stringify(JSON.parse('{\"a\":1}', $))"], replacer: ["(k, v) => typeof v === 'number' ? v + 1 : v", 'return JSON.stringify({ a: 1 }, $)'],
  getter: ['() => 7', 'const o = { get v() { return $() } }; return o.v'], getterSpread: ['() => 7', 'const o = { get v() { return $() } }; return { ...o }.v'],
  getterJson: ['() => 7', 'const o = { get v() { return $() } }; return JSON.stringify(o)'], getterEntries: ['() => 7', 'const o = { get v() { return $() } }; return Object.entries(o).join()'],
  getterAssign: ['() => 7', 'const o = { get v() { return $() } }; return Object.assign({ q: 1 }, o).v'],
  classGetter: ['() => 7', 'class C { get v() { return $() } }\nconst cs = [new C(), { v: 1 }]; let s = 0; for (const c of cs) s += c.v; return s'],
  calledGetter: ['() => () => 7', 'class C { get v() { return $() } }\nconst c = new C(); return c.v(1)'],
  setter: ['(x) => x + 1', 'class C { set v(x) { this.k = $(x) } }\nconst c = new C(); const put = (q) => { q.v = 4 }; put(c); return c.k'],
  installedGetter: ['() => 7', 'class B { constructor() { this.b = 1 } }\nclass C extends B { get v() { return $() } }\nconst c = new C(); return c.v ? c.v + c.b : 0'],
  installedSetter: ["(x) => [x, 'a']", 'class B { constructor() { this.b = 1 } }\nclass C extends B { set v(x) { this.b = $(x) } }\nconst c = new C(); c.v = 5; return typeof c.b + c.b.length'],
  testedGetter: ['() => 7', 'const o = { get v() { return $() } }; return o.v === undefined ? 1 : typeof o.v'],
  staticGetter: ['() => 7', 'class C { static get v() { return $() } }\nlet T = C; return T.v'], staticGetterTested: ['() => 7', 'class C { static get v() { return $() } }\nlet T = C; return T.v === undefined ? 1 : 2'],
  staticSetter: ['(x) => x + 1', 'let k = 0; class C { static set v(x) { k = $(x) } }\nlet T = C; T.v = 4; return k'],
  ownOverMethod: ['() => 7', 'class C { m() { return 1 } }\nconst c = new C(), d = new C(); c.m = $; return c.m() * 10 + d.m()'],
  optionLength: ['() => 8', 'return new ArrayBuffer(2, { get maxByteLength() { return $() } }).maxByteLength'], optionCause: ['() => 8', "return new Error('x', { get cause() { return $() } }).cause"],
  likeLength: ['() => 2', 'return Array.from({ get length() { return $() }, 0: 5, 1: 6 }).join()'], likeIndex: ['() => 5', 'return Uint8Array.from({ length: 2, get 0() { return $() }, 1: 6 }).join()'],
  likeSet: ['() => 5', 'const u = new Uint8Array(3); u.set({ length: 1, get 0() { return $() } }); return u.join()'], likeBorrowed: ['() => 5', "return Array.prototype.join.call({ length: 2, get 0() { return $() }, 1: 6 }, '-')"],
  valueOf: ['() => 7', 'const o = { valueOf: $ }; return o * 2'], valueOfAdded: ['() => 7', 'const o = { a: 1 }; o.valueOf = $; return o * 2'],
  valueOfGetter: ['() => () => 7', 'class C { get valueOf() { return $() } }\nreturn Number(new C())'], toPrimitive: ['(hint) => hint.length', 'const o = { a: 1 }; o[Symbol.toPrimitive] = $; return `${o}`'],
  functionValueOf: ['() => 7', 'const o = () => 1; o.valueOf = $; return o.valueOf() * 2'], functionPrimitive: ['() => 7', 'const o = () => 1; o[Symbol.toPrimitive] = $; return o[Symbol.toPrimitive]() * 2'],
  // (what a builtin value holds, run by a conversion of it)
  arrayValueOf: ['() => 7', 'const o = [1, 2]; o.valueOf = $; return o * 2'], arrayToString: ["() => 'z'", 'const o = [1, 2]; o.toString = $; return `${o}`'],
  arrayPrimitive: ['(hint) => hint.length', 'const o = [1]; o[Symbol.toPrimitive] = $; return +o'], arrayJoined: ["() => 'z'", 'const o = [1, 2]; o.toString = $; return [o, 1].join()'],
  arrayChained: ['() => 7', "const o = [1, 2]; o.valueOf = $; return 'a' + o + 'b'"], arrayKey: ["() => 'z'", 'const o = [1], t = { z: 5 }; o.toString = $; return t[o]'],
  arrayCompared: ['() => 7', 'const o = [1, 2]; o.valueOf = $; return o > 5'],
  functionConverted: ['() => 7', 'const o = () => 1; o.valueOf = $; return o * 2'], functionText: ["() => 'z'", 'const o = () => 1; o.toString = $; return `${o}`'],
  mapValueOf: ['() => 7', 'const o = new Map([[1, 2]]); o.valueOf = $; return o + 1'], setToString: ["() => 'z'", 'const o = new Set([1]); o.toString = $; return String(o)'],
  typedValueOf: ['() => 7', 'const o = new Uint8Array(2); o.valueOf = $; return o - 1'], bufferToString: ["() => 'z'", "const o = new ArrayBuffer(2); o.toString = $; return o + ''"],
  mapToJSON: ['() => 3', 'const o = new Map([[1, 2]]); o.toJSON = $; return JSON.stringify([o])'], typedToJSON: ['() => 3', 'const o = new Uint8Array(2); o.toJSON = $; return JSON.stringify({ o })'],
  toString: ["() => 'z'", 'const o = { toString: $ }; return `${o}`'], toStringAdded: ["() => 'z'", 'class C { constructor() { this.a = 1 } }\nconst o = new C(); o.toString = $; return [o, 1].join()'],
  toJSON: ['() => 3', 'return JSON.stringify([{ toJSON: $ }])'], iterator: ['function* () { yield 3 }', 'return [...{ [Symbol.iterator]: $ }].join()'],
  iteratorOfArray: ['function* () { yield 3 }', 'const o = [1]; o[Symbol.iterator] = $; return [...o].join()'], iteratorOfSet: ['function* () { yield 3; yield 4 }', 'const o = new Set([1]); o[Symbol.iterator] = $; return [...o].join()'],
  then: ['(a) => a + 1', 'return await Promise.resolve(4).then($)'], rejected: ['(a) => a + 1', 'return await Promise.reject(4).catch($)'],
  settled: ['() => { s += 1 }', 'let s = 0; @; await Promise.resolve(4).finally($); return s'], executor: ['(res) => res(5)', 'return await new Promise($)'],
  thenable: ['(res) => res(5)', 'return await { then: $ }'], thenableArray: ['(res) => res(5)', 'const give = async () => { const a = [1]; a.then = $; return a }; return await give()'],
  each: ['(a) => a + 1', 'return (await Promise.all([1, 2].map(async (x) => $(x)))).join()'], microtask: ['() => { s += 1 }', 'let s = 0; @; queueMicrotask($); await null; await null; return s'],
  asyncIterator: ['(a) => a + 1', 'async function* it() { yield 1; yield 2 }\nlet s = 0; for await (const x of it()) s += $(x); return s'],
}

// What the compiler refuses by name: its message says so, and it is no answer.
const REFUSED = /not supported|not iterable|function expression/

const all = []
for (const [run, [fn, prog]] of Object.entries(RUN)) for (const [hold, make] of Object.entries(HOLD)) {
  const [put, name] = make(fn), text = prog.replaceAll('$(', () => `${name}(`).replace(/\$(?!\{)/g, () => name)
  const body = text.includes('@;') ? text.replace('@;', () => put ? put + ';' : '') : `${put}\n${text}`
  all.push({ at: all.length, name: `${run}, held by ${hold}`, src: `export const f = ${/\bawait\b/.test(prog) ? 'async ' : ''}() => { ${body} }` })
}
const LEVELS = levels(0, 2, 3, 'speed', 'size')

test(sampled(`run ways population: ${all.length} programs of a function by the way it is run and the way it is held, against Node`), async () => {
  let checks = 0, refused = 0
  const shown = []
  for (const { name, src, at } of sample(all, 'run ways')) {
    const optimize = LEVELS[at % LEVELS.length]   // (what the summary follows is the same at each: the program meets one)
    const _open = at % 7 === 3   // (and where prototypes are values, the runtime runs what an object holds: std/open.js)
    let want
    try { want = await new Function(`"use strict"; ${src.replace('export const f =', 'return')}`)()() } catch (e) { want = `throws ${e.name}` }
    checks++
    let got
    try { got = await jz(src, { optimize, _open }).exports.f() } catch (e) {
      if (REFUSED.test(e.message)) { refused++; continue }
      got = e.message === 'unreachable' ? 'a trap: the summary never reached the function' : `throws ${e.name}`
    }
    if (!Object.is(got, want)) shown.push(`${name} at ${JSON.stringify(optimize)}${_open ? ', prototypes values' : ''}: ${got} for ${want}`)
  }
  is(shown.length ? `${shown.length} of ${checks} differ: ${shown.slice(0, 8).join('; ')}` : 'none differs', 'none differs')
  if (!onKernel()) is(refused * 8 < checks, true, `${refused} of ${checks} refused by name`)
})
