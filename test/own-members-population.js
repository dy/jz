// An array, a Map, a Set or a typed array may hold a member of its own under a builtin's name (webpack's chunk loader
// gives an array its own `push`). A call of the name on that object runs the own function and answers its value; on any
// other object the builtin runs, with what the builtin does.
//
// The summary took a call of a name some object held for one that may run the own function and left out what the builtin
// does (src/summary/index.js method): an array popped, filled with strings or given an element kept the length and the
// kinds it had. The second population holds the other way: the own function's value is no array the builtin builds.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// a receiver of each kind, and the builtins that change it or what a closure holds: `[method, the call, what is read]`
const ENDS = "const u = X[X.length - 1], v = X[0], w = X[2]; s = typeof u + u + '|' + typeof v + v + '|' + typeof w + w + '|' + X.length;"
const RECEIVERS = {
  'an array': { make: '[1, 2, 3]', sib: '[4, 5, 6]', calls: {
    push: ["X.push('s');", ENDS], unshift: ["X.unshift('s');", ENDS], pop: ['X.pop();', ENDS], shift: ['X.shift();', ENDS], splice: ["X.splice(1, 1, 's', 'u');", ENDS], fill: ["X.fill('s');", ENDS], reverse: ['X.reverse();', ENDS],
    sort: ["X.sort((a, b) => { c = 's'; return b - a });", 's = typeof c + c + X.join();'], forEach: ["X.forEach(q => { c = 's' + q });", 's = typeof c + c;'], map: ["const y = X.map(q => { c = 't'; return 's' + q });", 's = typeof y[1] + y[1] + y[3] + typeof c + c;'],
    concat: ["const y = X.concat(['s']);", 's = typeof y[3] + y[3] + y[4] + y.length;'], slice: ['const y = X.slice(1);', "s = typeof y[1] + y[1] + y[2] + '|' + y.length;"], filter: ['const y = X.filter(q => q > 1);', "s = y[1] + '|' + y[2] + '|' + y.length;"],
    reduce: ["c = X.reduce((a, q) => a + q, '');", 's = typeof c + c;'], copyWithin: ['X.copyWithin(0, 1);', ENDS] } },
  'a Map': { make: '(new Map([[1, 2]]))', sib: '(new Map([[3, 4]]))', calls: {
    set: ["X.set(1, 's');", "const u = X.get(1); s = typeof u + u + X.size;"], delete: ['X.delete(1);', 'const u = X.get(1); s = typeof u + u + X.size;'], clear: ['X.clear();', 'const u = X.get(1); s = typeof u + u + X.size;'],
    forEach: ["X.forEach(q => { c = 's' + q });", 's = typeof c + c;'], get: ['c = X.get(1);', 's = typeof c + c;'] } },
  'a Set': { make: '(new Set([1]))', sib: '(new Set([2]))', calls: {
    add: ["X.add('s');", 'for (const q of X) c = q; s = typeof c + c + X.size;'], delete: ['X.delete(1);', 's = X.has(1) + String(X.size);'], clear: ['X.clear();', 's = X.has(1) + String(X.size);'], forEach: ["X.forEach(q => { c = 's' + q });", 's = typeof c + c;'] } },
  'a typed array': { make: '(new Float64Array([3, 1, 2]))', sib: '(new Float64Array(3))', calls: {
    set: ['X.set([7], 1);', "s = X.join() + '|' + X[1];"], fill: ['X.fill(7);', "s = X.join() + '|' + X[2];"], sort: ['X.sort();', "s = X.join() + '|' + X[0];"], map: ['const y = X.map(q => { c = "s"; return q * 2 });', "s = y[1] + '|' + y[3] + typeof c + c;"],
    subarray: ['const y = X.subarray(1);', "s = y[1] + '|' + y[2] + '|' + y.length;"], forEach: ["X.forEach(q => { c = 's' + q });", 's = typeof c + c;'] } },
}
// how a sibling comes to hold its own member: NAME, the sibling B
const GIVEN = {
  'by its name': () => 'B.NAME = () => 0;', 'by a function': () => 'const own = (q) => { q.NAME = () => 0 }; own(B);', 'with an argument': () => 'B.NAME = (q) => { t = q; return t };', 'on a branch': () => 'if (n > 5) B.NAME = () => 0;',
  'called too': () => 'B.NAME = () => 0; t = B.NAME(1);', 'on an object beside': () => 'const o = { NAME: () => 0 }; t = o.NAME(1);', 'as the builtin itself does': () => 'let held = 0; B.NAME = (...q) => { held = q.length; return held }; t = B.NAME(1, 2);',
}
const PLACES = {
  'straight on': (a, r) => `const X = MAKE; ${a} ${r}`, 'in a loop': (a, r) => `const X = MAKE; for (let i = 0; i < 1; i++) { ${a} ${r} }`, 'in a function': (a, r) => `const X = MAKE; const g = (X) => { ${a} ${r} }; g(X);`,
  'in a closure': (a, r) => `const X = MAKE; const g = () => { ${a} ${r} }; g();`, 'behind another name': (a, r) => `const z = MAKE, X = z; ${a} ${r}`, 'in an object': (a, r) => `const p = { x: MAKE, y: 1 }; const X = p.x; ${a} ${r}`,
  'on a branch': (a, r) => `const X = MAKE; if (n >= 0) { ${a} ${r} }`,
}
const BESIDE = Object.entries(RECEIVERS).flatMap(([kind, { make, sib, calls }]) => Object.entries(calls).flatMap(([name, [act, read]]) => Object.entries(GIVEN).flatMap(([given, give]) => Object.entries(PLACES).map(([place, at]) => ({
  name: `${kind}'s ${name} ${place}, a sibling's own given ${given}`, sides: [`${kind}.${name}`, given, place], args: [[2], [9]],
  src: `export let f = (n) => { let s = '', c = 0, t = 0; const B = ${sib}; ${give()} ${at(act, read)} return s + '|' + t }`.replaceAll('NAME', name).replaceAll('MAKE', make).replace(/\bX\b/g, 'xs').replace(/\bB\b/g, 'sib') })))))

test(sampled("own members: a builtin does what it does beside an object with its own member of the name"), () => {
  population('beside an own member', everyPair(BESIDE), { configs: [0, 'size', 'speed'], chunk: 6 })
})

const VALUES = { 'a number': '5', 'a text': "'abc'", 'undefined': 'undefined', 'an object with a length': '({ length: 7 })', 'a list': "['q']", 'null': 'null', 'a boolean': 'true', 'the array itself': 'b' }
const USES = {
  'its type': 'typeof r', 'a sum': 'r + 1', 'a text': "'' + r", 'its length': "r == null ? 'none' : String(r.length)", 'a compare': 'r === 5', 'a test': 'r ? 1 : 0', 'is it an array': 'Array.isArray(r)', 'its first': "r == null ? 'none' : String(r[0])", 'a JSON text': 'JSON.stringify(r)',
}
const CALLS = {
  'an array': ['[4, 5, 6]', { slice: '1', splice: '1, 1', concat: '[1]', map: 'v => v', filter: 'v => v > 4', flat: '', toSorted: '', toReversed: '', with: '0, 9', fill: '1', reverse: '', sort: '', join: '', pop: '', at: '0', indexOf: '5' }],
  'a Set': ['new Set([1, 2])', { add: '3', has: '1' }], 'a Map': ['new Map([[1, 2]])', { get: '1', set: '1, 3' }], 'a typed array': ['new Float64Array([1, 2])', { slice: '1', map: 'v => v', fill: '3', indexOf: '2' }],
}
const HOW = {
  'a const': (c, u) => `const r = ${c}; return ${u}`, 'the call itself': (c, u) => `return ${u.replace(/\br\b/g, `(${c})`)}`, 'a function given it': (c, u) => `const g = (b) => ${c}; const r = g(b); return ${u}`, 'a let given later': (c, u) => `let r = 0; r = ${c}; return ${u}`,
  'a field': (c, u) => `const o = { r: ${c}, t: 1 }; return ${u.replace(/\br\b/g, 'o.r')}`,
}
const ANSWERS = Object.entries(CALLS).flatMap(([kind, [make, calls]]) => Object.entries(calls).flatMap(([name, args]) => Object.entries(VALUES).flatMap(([value, v]) => Object.entries(USES).flatMap(([use, u]) => Object.entries(HOW).map(([how, text]) => ({
  name: `${kind}'s own ${name} answers ${value}, ${use} of ${how}`, sides: [`${kind}.${name}`, value, use, how], args: [[]],
  src: `export let f = () => { const b = ${make}; b.${name} = () => ${v}; ${text(`b.${name}(${args})`, u)} }` }))))))

test(sampled('own members: a call answers what the own function does'), () => {
  population('own answers', everyPair(ANSWERS), { configs: [0, 'size', 'speed'], chunk: 6 })
})

// The same of a class's method: an instance given its own under the name, from outside the class, by a method of it or under a
// key only the run knows, answers by it, its kind whatever the method's is, and every other instance by the method.
const STORES = {
  'by its name': 'a.cb = OWN', 'by a function': 'put(a, OWN)', 'in a list': '[a][n & 0].cb = OWN', 'beside other kinds': 'ls[n & 0] = a; ls[n & 0].cb = OWN', 'by Object.assign': 'Object.assign(a, { cb: OWN })', 'in an object': 'const box = { a }; box.a.cb = OWN',
  'under a key': "a[n > 90 ? 'zz' : 'cb'] = OWN", 'by a method': 'a.on(OWN)', 'by a method, under a key': "a.set(n > 90 ? 'zz' : 'cb', OWN)", 'on a branch': 'if (n) a.cb = OWN',
}
const OWNS = { 'a number\'s': '(x) => 50 + x', 'a text\'s': '(x) => `own ${x}`', 'a list\'s': '(x) => [7, x]', 'several kinds\'': 'named', 'another method': 'b.other', 'no function, null': 'null', 'no function, a number': '4.5' }
const CLASSES = { 'a class': 'class Q { k = 6; BODY }', 'its base': 'class P { k = 6; BODY } class Q extends P { z = 1 }', 'the class over its base': "class P { k = 6; cb(x) { return 'base' } } class Q extends P { BODY }" }
const ASKED = {
  'both called': 'return show(() => a.cb(3)) + show(() => b.cb(4))', 'the other first': 'return show(() => b.cb(4)) + show(() => a.cb(3))', 'from a method': 'return show(() => a.run(3)) + show(() => b.run(4))', 'one of the two': 'return show(() => (n & 1 ? a : b).cb(3))',
  'where it is there': 'return show(() => a.cb?.(3)) + show(() => b.cb?.(4))', 'beside other kinds': 'ls[1] = a; ls[2] = b; return show(() => ls[1].cb(3)) + show(() => ls[2].cb(4))', 'with a receiver': 'return show(() => a.cb.call(a, 3)) + show(() => b.cb.call(b, 4))',
  'added to': 'return show(() => a.cb(3) + 1)', summed: 'return show(() => { let s = 0; for (const q of [a, b]) s += q.cb(3); return s })', 'read, then called': 'const g = a.cb, h = b.cb; return show(() => typeof g === "function" ? g(1) : g) + show(() => typeof h)',
  'its type': 'return typeof a.cb + typeof b.cb', 'read or another': 'const g = a.cb ?? ((x) => x); return show(() => typeof g === "function" ? g(1) : g)', 'tested': 'return (a.cb ? 1 : 2) + (b.cb ? 10 : 20)', 'in an object': 'const o = { g: a.cb, h: b.cb }; return typeof o.g + typeof o.h',
}
const METHODS = Object.entries(STORES).flatMap(([store, st]) => Object.entries(OWNS).flatMap(([own, v]) => Object.entries(CLASSES).flatMap(([cls, c]) => Object.entries(ASKED).map(([asked, use]) => ({
  name: `an instance of ${cls} given ${own} ${store}, ${asked}`, sides: [store, own, cls, asked], args: [[0], [1]],
  src: `${c.replace('BODY', `cb(x) { return x * 2 } other(x) { return 'other' + x } run(x) { return this.cb(x) } ${/a\.on/.test(st) ? 'on(c) { this.cb = c }' : /a\.set/.test(st) ? 'set(k, v) { this[k] = v }' : ''}`)}
const named = (x) => x > 3 ? 'named four' : { a: x }, ls = [1, 'some text', null], put = (o, g) => { o.cb = g }
const show = (h) => { try { const v = h(); return typeof v === 'object' ? JSON.stringify(v) : String(v) } catch (e) { return 'threw ' + e.name } }
export let f = (n) => { const a = new Q(), b = new Q(); ${st.replace('OWN', v)}; ${use} }` })))))

test(sampled("own members: an instance's own function is called in its method's place, whatever the two answer"), () => {
  population("a method's name", everyPair(METHODS), { configs: [0, 'size', 'speed'], chunk: 6, own: ['P', 'Q', 'named', 'ls', 'put', 'show'] })
})
