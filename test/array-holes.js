import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { levels, onWasi, onKernel } from './_matrix.js'
import { oracle, funcWat, jz, compile } from './util.js'
import parseWat from 'watr/parse'
import encodeWat from 'watr/compile'

const tiers = () => levels(0, 1, 2, 3, 'size')
const signature = `function sig(a) { return [a.length, Object.keys(a), Object.values(a), Object.entries(a)] }`
const runCases = (src, calls) => {
  for (const optimize of tiers()) {
    const js = oracle(src), wasm = jz(src, { optimize }).exports
    for (const [name, args] of calls) is(wasm[name](...args), js[name](...args), `${name} ${args} O${optimize}`)
  }
}

test('array holes: literals, gaps, deletion and length changes retain own undefined', () => {
  const src = `${signature}
    export function f(mode) {
      const a = mode === 0 ? [] : mode === 1 ? new Array(4) : mode === 3 ? [,] : mode === 4 ? [undefined] : [, undefined, 7, ,];
      const before = sig(a);
      a[5] = undefined;
      const grown = sig(a);
      delete a[2]; delete a[20];
      const deleted = sig(a);
      a[0] = undefined; a[2] = 9;
      const inserted = sig(a);
      a.length = 1; a.length = 4;
      return [before, grown, deleted, inserted, sig(a),
        0 in a, 1 in a, '0' in a, '1' in a, Object.hasOwn(a, 0), Object.hasOwn(a, 1),
        a.hasOwnProperty('0'), a.hasOwnProperty('1'), a[1], a['1'], a.at(1)];
    }`
  runCases(src, [0, 0, 1, 2, 3, 4, 0].map(n => ['f', [n]]))
})

test('array holes: value iteration visits undefined while property callbacks skip absent cells', () => {
  const src = `${signature}
    export function f(n) {
      const a = new Array(n); if (n > 1) a[1] = undefined; if (n > 3) a[3] = 9;
      let count = 0, sum = 0, found = 0; const visited = [];
      const mapped = a.map((v, i) => {count++; return i});
      a.forEach((v, i) => {sum += i});
      a.find((v, i) => {found++; return false});
      for (const v of a) visited.push(v);
      let reduced; try { reduced = a.reduce((acc, v) => acc) } catch (e) { reduced = e instanceof TypeError }
      return [count, sum, found, sig(mapped), sig(a.filter(v => true)),
        a.some(v => true), a.every(v => false), a.reduce((acc, v, i) => acc + i, 0),
        a.reduceRight((acc, v, i) => acc + i, 0), reduced,
        a.indexOf(undefined), a.lastIndexOf(undefined), a.includes(undefined),
        a.findIndex(v => v === undefined), a.findLastIndex(v => v === undefined),
        [...a.keys()], [...a.values()], [...a.entries()], visited];
    }`
  runCases(src, [0, 0, 1, 4, 2, 0].map(n => ['f', [n]]))
})

// A callback loop re-resolves its receiver each step (ir/arrays.js arrayLoop):
// that resolve and the one before the loop were one node, so the speed tier's
// hop hoisting (optimize/forward-hops.js), rewriting the loop's, rewrote the
// length read before the loop to a local set only after it, and the read
// trapped. A handler before the loop is what keeps the receiver's hop.
test('array holes: a callback loop after a handler reads its length before the hop it hoists', () => {
  const methods = ['every(v => false)', 'some(v => v === 9)', 'find(v => v === 9)', 'findIndex(v => v === 9)', 'map(v => v).length', 'filter(v => true).length', 'reduce((s, v) => s + (v ?? 1), 0)']
  const src = methods.map((m, k) => `export function f${k}(n) { const a = new Array(n); if (n > 2) a[2] = 9
  try { if (n > 9) throw 1 } catch (e) { } return a.${m} }`).join('\n')
  const js = oracle(src)
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const wasm = jz(src, { optimize }).exports
    for (let k = 0; k < methods.length; k++) for (const n of [0, 1, 3]) is(wasm[`f${k}`](n), js[`f${k}`](n), `${methods[k]} n=${n} O${optimize}`)
  }
})

test('array holes: callbacks observe deletion, growth and reinserted later indices', () => {
  const src = `${signature}
    export function f(mode) {
      const a = [1, undefined, 3, 4], seen = [];
      const out = a.map((v, i, source) => {
        seen.push(i);
        if (i === 0) { delete source[1]; if (mode) source[2] = undefined; else source.length = 2; source[3] = 8; source[8] = 12 }
        if (i === 2) { delete source[3]; source[3] = undefined }
        return v;
      });
      return [seen, sig(out), sig(a)];
    }`
  runCases(src, [0, 0, 1, 0].map(n => ['f', [n]]))
})

test('array holes: raw copies preserve occupancy and value copies densify', () => {
  const src = `${signature}
    export function f(mode) {
      const a = mode ? [, undefined, 3, , 1] : [];
      const sliced = a.slice(), cat = a.concat(a), copied = a.slice(); copied.copyWithin(1, 0, 3);
      const rev = a.slice().reverse(), sorted = a.slice().sort();
      const removed = a.slice(); const tail = removed.splice(1, 2);
      const fill = a.slice().fill(undefined, 1, 3);
      const dense = [Array.from(a), [...a], a.toSorted(), a.toReversed(), a.toSpliced(1, 2)];
      if (mode) dense.push(a.with(0, 8));
      const pushed = []; pushed.push(...a); const shifted = []; shifted.unshift(...a);
      return [sig(a), sig(sliced), sig(cat), sig(copied), sig(rev), sig(sorted), sig(removed), sig(tail), sig(fill),
        dense.map(x => sig(x)), sig(pushed), sig(shifted), sig([, ...a, , undefined]),
        sig([, a, , [undefined, , 2]].flat()), sig(a.flatMap(x => [, x])),
        a.join('|'), JSON.stringify(a)];
    }`
  runCases(src, [0, 0, 1, 0, 1].map(n => ['f', [n]]))
  // a value copy rewrites its holes alone: each slot tested, nothing called
  const pass = funcWat(compile(src, { wat: true }), '__arr_values')
  ok(pass && !/\(call /.test(pass), 'the hole pass of a value copy calls nothing')
})

// Where the vectorizer runs, the hole pass tests eight cells a round and walks
// only a round that holds a hole: every length past and short of a round, a
// hole at every position, a dense copy and a holey one.
test('array holes: value copies of every length read each hole undefined, by rounds of cells', () => {
  const src = `const h = (a) => { let x = 7; for (let i = 0; i < a.length; i++) x = (x * 31 + (a[i] === undefined ? 1000 : a[i] + 1)) | 0; return x }
    export function f(n) {
      let out = 0
      for (let hole = -1; hole < n; hole++) {
        const src = []
        for (let i = 0; i < n; i++) if (i !== hole) src[i] = i
        if (hole === n - 1) src.length = n
        const a = [-1]; a.push(...src)
        const b = [...src, 5]
        out = (out * 7 + h(a) + h(b) + a.length + b.length + (0 in a ? 1 : 0) + (hole + 1 in a ? 2 : 0)) | 0
      }
      return out
    }`
  runCases(src, [0, 1, 7, 8, 9, 15, 16, 17, 24, 33].map(n => ['f', [n]]))
  const pass = funcWat(compile(src, { wat: true, optimize: 'speed' }), '__arr_values')
  ok(/v128\.any_true/.test(pass), 'the speed tier tests a round of cells at once')
})

test('array holes: reads normalize absence before primitive use and recover from property errors', () => {
  const src = `export function f(mode) { const a = [, undefined, {x: 7}]; const k = mode | 0;
      if (k === 3) return [a.pop().x, a.shift(), a.pop()];
      return [a[k] === undefined, typeof a[k], String(a[k]), Number(a[k]), a.at(k)]; }
    export function read(k) { const a = [, {x: 7}]; return a[k | 0].x }`
  for (const optimize of tiers()) {
    const js = oracle(src), wasm = jz(src, { optimize }).exports
    for (const k of [0, 0, 1, 3, -1, 0]) is(wasm.f(k), js.f(k), `value ${k} O${optimize}`)
    for (const k of [0, 0, 1, 2, 1]) {
      if (k === 1) is(wasm.read(k), js.read(k))
      else throws(() => wasm.read(k), TypeError)
    }
  }
})

test('array holes: dense direct reads retain their existing load path', () => {
  const wat = compile('export function f(i) { const a = [2, 3, 4]; return a[i | 0] }', { wat: true, optimize: 2, watr: false })
  ok(!/\(call \$__arr_value\b/.test(wat), 'proven dense indexed read needs no absent-cell normalization')
})

test('array holes: aliased deletes invalidate dense reads and no-seed fusion finds a present slot', () => {
  const src = `${signature}
    function remove(a) { delete a[0] }
    export function f(flag) {
      const a = [1, 2], b = flag ? a : {};
      delete b[0]; remove(a);
      const c = [, 5, , 9, ,];
      return [a[0], sig(a), c.map(x => x * 2).reduce((x, y) => x + y),
        c.reduce((x, y) => x - y), c.reduceRight((x, y) => x - y),
        c.filter(x => true).reduce((x, y) => x + y)];
    }
    export function empty() { return [,].map(x => x).reduce((x, y) => x + y) }`
  for (const optimize of tiers()) {
    const js = oracle(src), wasm = jz(src, { optimize }).exports
    for (const flag of [0, 0, 1, 0]) {
      is(wasm.f(flag), js.f(flag))
      throws(() => wasm.empty(), TypeError)
    }
  }
})

test('array holes: compiled Array+ mutations preserve host occupancy and reuse', () => {
  const src = `${signature}
    export function f(a, mode) {
      const before = sig(a);
      a.push(undefined);
      if (mode) delete a[0]; else a[1] = undefined;
      a.length += 2;
      return [before, sig(a)];
    }`
  for (const optimize of tiers()) {
    const js = oracle(src), wasm = jz(src, { optimize }).exports
    const a = [, undefined, 7], b = [, undefined, 7];
    let retained;
    for (const mode of [0, 0, 1, 0]) {
      const expected = js.f(a, mode), got = wasm.f(b, mode)
      is(got, expected)
      is(Object.keys(b), Object.keys(a), 'copy-back keeps own undefined and absent slots distinct')
      is(b, a)
      if (retained) is(retained[0], retained[1], 'earlier decoded results survive later calls')
      retained = [got, expected]
    }
  }
})

test('array holes: numeric absence converts once without broad ToNumber and mixed values still coerce', () => {
  const numeric = `export function f(n) {
    const a = [1, 2, 3], b = a; b[0] = n;
    a.forEach((x, i) => { a[i] = x * 2 });
    let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s;
  }
  export function hole(k) { const a = [1, 2]; a[4] = 3; const x = a[k | 0]; return x * 2 }`
  const mixed = `export function f(k) {
    const a = [1, null, true, '6', {valueOf(){return 8}}, undefined];
    const x = a[k | 0]; return x * 2;
  }`
  for (const optimize of tiers()) {
    const js = oracle(numeric), wasm = jz(numeric, {optimize}).exports
    for (const n of [0, 0, 7, -3, 0]) is(wasm.f(n), js.f(n))
    for (const k of [0, 2, 2, 4, 9, 0]) is(wasm.hole(k), js.hole(k))
    const expected = oracle(mixed), actual = jz(mixed, {optimize}).exports
    for (const k of [0, 1, 2, 3, 4, 5, 9, 0]) is(actual.f(k), expected.f(k))
    const wat = compile('export function f(k) { const a = [1, 2]; a[4] = 3; const x = a[k | 0]; return x * 2 }', {optimize, wat:true})
    ok(!/\$__to_num[ )]/.test(wat), `Number|absent keeps the existing no-ToNumber bar O${optimize}`)
  }
})

test('array holes: a missing value stored into an array never reaches arithmetic as the undefined box', () => {
  // a hole reads as a NaN where a number is wanted (ir/coerce.js storedElement); a
  // stored missing value is the undefined box, whose bits a Number result would
  // cross to the host with: those cells convert, the sum is NaN
  const src = `const miss = (k) => { const m = new Map(); m.set('present', 1); return m.get(k) }
    export const sum = (k) => { const a = [1, 2, 3]; a[k] = miss('x'); let s = 0; for (let i = 0; i < 3; i++) s += a[i]; return s }
    export const scaled = (k) => { const a = new Array(4).fill(0); a[k] = miss('x'); let s = 0; for (let i = 0; i < 4; i++) s = s + a[i] * 2; return s }
    export const holey = (k) => { const a = new Array(4).fill(1); a[k + 6] = 2; let s = 0; for (let i = 0; i < 8; i++) s += a[i]; return s }
    export const field = () => ({ x: miss('x') }).x + 1`
  runCases(src, [['sum', [1]], ['sum', [5]], ['scaled', [2]], ['holey', [0]], ['holey', [-6]], ['field', []]])
})

test('array holes: dense length growth and BigInt payloads keep separate value and presence bits', () => {
  const src = `${signature}
    export function f(n) {
      const a = [1]; a.length = n;
      const assigned = [1]; Object.assign(assigned, {length: n});
      let visits = 0; assigned.forEach(x => { visits++ });
      const b = [, 0x7ff87fffffffffffn, undefined, NaN];
      return [sig(a), a[1], 1 in a, sig(assigned), assigned[1] === undefined, visits, sig(b), sig([...b]), sig(b.map(x => x))];
    }
    export function dynamic(key, n) {
      const a = [1]; Object.assign(a, {[String(key)]: n});
      let visits = 0; a.forEach(x => {visits++});
      return [sig(a), a[1] === undefined, visits];
    }`
  runCases(src, [1, 1, 4, 0, 2, 1].map(n => ['f', [n]]))
  runCases(src, [['length', 4], ['length', 4], ['4', 7], ['length', 0], ['length', 1]].map(args => ['dynamic', args]))
})

test('array holes: structured cloning preserves nested occupancy and shared children', () => {
  const src = `${signature}
    export function f(mode) {
      const child = [, undefined, mode], a = [child, , child, undefined];
      const b = structuredClone(a); b[0][2] = 8;
      return [sig(a), sig(b), sig(b[0]), b[0] === b[2], b[0] === child, child[2]];
    }`
  runCases(src, [0, 0, 1, 0].map(n => ['f', [n]]))
})

test('array holes: a fixed sparse literal keeps find callbacks nullable', () => {
  const src = `export function f() { const a = [, 2];
    return [a.findIndex(v => v === undefined), a.find(v => v === undefined),
      a.findLastIndex(v => typeof v === 'undefined'), a.every(v => v !== undefined)]; }`
  runCases(src, [['f', []], ['f', []]])
})

test('array holes: materialized absent values remain present callback arguments', () => {
  const src = `${signature}
    export function f(mode) {
      const holes = [,], read = holes[0];
      const a = mode === 0 ? [read, 1] : mode === 1 ? [] : mode === 2 ? [1, 2] : Array.from(holes);
      if (mode === 1) a.push(read, 1);
      if (mode === 2) a[0] = read;
      const seen = []; a.forEach(x => seen.push(x === undefined ? 5 : x));
      return [sig(a), a.map(x => x === undefined ? 5 : x), a.filter(x => x === undefined), seen,
        a.reduce((s, x) => s + (x === undefined ? 5 : x), 0), a.every(x => x !== undefined)];
    }`
  runCases(src, [0, 0, 1, 2, 3, 0].map(n => ['f', [n]]))
})

test('array holes: typed numeric reads fold only their missing arm', () => {
  for (const Ctor of ['Float32Array', 'Float64Array', 'Int16Array']) {
    const src = `const a = new ${Ctor}([1, 2, 3, 4]);
      export function read(i) { return a[i] * 2 }
      export function sum(offset, count) { let s = 0; for (let i = 0; i < count; i++) s += a[offset + i] * 2; return s }`
    for (const optimize of tiers()) {
      const js = oracle(src), wasm = jz(src, {optimize}).exports
      for (const i of [0, 0, 3, 4, -1, .5, NaN, Infinity, 1]) is(wasm.read(i), js.read(i))
      for (const args of [[0, 0], [0, 0], [0, 4], [1, 3], [3, 2], [-1, 2], [0, 4]]) is(wasm.sum(...args), js.sum(...args))
      const wat = compile(src, {optimize, wat: true, watr: false})
      ok(!/\(i64.eq\b/.test(funcWat(wat, 'read')), `${Ctor} O${optimize}: the miss arm folds without a sentinel comparison`)
    }
  }
})

// A construction every element of which is stored before any read sees it (a
// covering loop, `fill`) raises no hole of its own; another array that reaches
// the same reader joins its cell and keeps its holes (summary/index.js
// filledSites), whatever order the joins come in. So does a count alias: the
// count of one construction does not bound a read of another joined with it.
// Each program is a module of its own: the order of the joins is the case.
const HOLES = `const holes = (a) => { let s = 0; for (let i = 0; i < a.length; i++) if (a[i] === undefined) s++; return s }\n`
const FILLED = {
  covering: HOLES + `export let main = (n) => { const y = new Array(3); const r1 = holes(y); const x = new Array(n); for (let i = 0; i < n; i++) x[i] = i; return r1 * 100 + holes(x) }`,
  coveringBoth: HOLES + `export let main = (n) => { const y = Array(3); const x = new Array(n); for (let i = 0; i < n; i++) x[i] = i; return holes(y) * 100 + holes(x) }`,
  coveringFirst: HOLES + `export let main = (n) => { const x = new Array(n); for (let i = 0; i < n; i++) x[i] = i; const r0 = holes(x); const y = new Array(3); return holes(y) * 100 + r0 }`,
  fill: HOLES + `export let main = (n) => { const y = new Array(3); const r1 = holes(y); const x = new Array(n).fill(7); return r1 * 100 + holes(x) }`,
  literal: HOLES + `export let main = (n) => { const y = [1, , 3]; const r1 = holes(y); const x = new Array(n); for (let i = 0; i < n; i++) x[i] = i; return r1 * 100 + holes(x) }`,
  closure: `export let main = (n) => { const y = new Array(3); const x = new Array(n); for (let i = 0; i < n; i++) x[i] = i
    const holes = (a) => { let s = 0; for (let i = 0; i < a.length; i++) if (a[i] === undefined) s++; return s }
    const r1 = holes(y); return r1 * 100 + holes(x) }`,
  field: HOLES + `export let main = (n) => { const y = new Array(3); const o = { a: y }; const r1 = holes(o.a); const x = new Array(n); for (let i = 0; i < n; i++) x[i] = i; o.a = x; return r1 * 100 + holes(o.a) }`,
  // (a store that reads the array it fills reads its holes: the loop covers nothing)
  readsSelf: `export let main = (n) => { const x = new Array(n); for (let i = 0; i < n; i++) x[i] = x[n - 1 - i] === undefined ? 1 : 2; let s = 0; for (let i = 0; i < n; i++) s += x[i]; return s }`,
  countAlias: `export let main = (k) => { const z = [1, 2, 3, 4, 5, 6, 7, 8]; const n = z.length; const x = new Array(n); const y = new Array(3)
    const w = k ? x : y; let s = 0; for (let i = 0; i < z.length; i++) s += w[i] === undefined ? 1 : 100; return s }`,
  // (the count as the loop's bound: the array's own length, the same integer, a value that reads it)
  ownLength: HOLES + `export let main = (n) => { const y = new Array(3); const x = new Array(n); for (let i = 0; i < x.length; i++) x[i] = i; return holes(y) * 100 + holes(x) }`,
  sameInteger: HOLES + `const N = 6\nexport let main = (n) => { const x = new Array(6); for (let i = 0; i < N; i++) x[i] = i + n; const y = new Array(N); for (let i = 0; i < 6; i++) y[i] = i; return holes(x) * 100 + holes(y) }`,
  readsCount: HOLES + `export let main = (n) => { const x = new Array(n); for (let i = 0; i < n; i++) x[i] = (i * 3 + 1) % n; return holes(x) }`,
  // (a bound short of the count, another array's length, a count the value moves: the holes stay)
  boundShort: HOLES + `const N = 6, M = 5\nexport let main = (n) => { const x = new Array(N); for (let i = 0; i < M; i++) x[i] = i; const y = new Array(6); for (let i = 0; i < 5; i++) y[i] = i + n; return holes(x) * 100 + holes(y) }`,
  boundOther: HOLES + `export let main = (n) => { const y = new Array(3); const x = new Array(n + 4); for (let i = 0; i < y.length; i++) x[i] = i; return holes(x) }`,
  countMoves: HOLES + `export let main = (n) => { let m = n + 4; const x = new Array(m); for (let i = 0; i < m; i++) x[i] = (m = 2); return holes(x) }`,
}

test('array holes: a filled array leaves the holes of an array its cell joins', () => {
  for (const [name, src] of Object.entries(FILLED)) {
    const js = oracle(src)
    for (const optimize of tiers()) {
      const wasm = jz(src, { optimize }).exports
      for (const n of [4, 0, 1]) is(wasm.main(n), js.main(n), `${name}(${n}) O${optimize}`)
    }
  }
})

// One load serves two reads of an element in a statement list (compile/cse-load.js). The
// temp of a read the body proves inside the length is present only where the element is:
// a hole, a deleted element, a stored undefined or null read there as they are.
test('array holes: an element read twice inside the length keeps its hole for the second read', () => {
  const holed = `const A = new Array(8)\nfor (let i = 0; i < 8; i += 2) A[i] = i * 0.5 - 7\n`
  const loop = (body, pre = holed) => `${pre}export let m = () => { let h = 7, t = 0; for (let s = 0; s < A.length; s++) { ${body} } return h + t }`
  const word = `h = Math.imul(h ^ (A[s] | 0), 16777619)`
  const programs = {
    'a word, then ??': loop(`${word}; t += A[s] ?? 1`),
    '?? first': loop(`t += A[s] ?? 1; ${word}`),
    'a word, then === undefined': loop(`${word}; t += A[s] === undefined ? 1 : A[s]`),
    'a word, then typeof': loop(`${word}; t += typeof A[s] === 'number' ? A[s] : 1`),
    'a word, then != null': loop(`${word}; if (A[s] != null) t += A[s]; else t += 1`),
    'a word, then a call that tests': `const f = v => v ?? 1\n` + loop(`${word}; t += f(A[s])`),
    '>>> 0, then ??': loop(`h = (h + (A[s] >>> 0)) | 0; t += A[s] ?? 1`),
    'a product, ??, a word': loop(`h += A[s] * 2; t += A[s] ?? 1; h ^= A[s] | 0`),
    'integers': loop(`${word}; t += A[s] ?? 1`, `const A = new Array(8)\nfor (let i = 0; i < 8; i += 2) A[i] = i - 7\n`),
    'through a parameter': holed + `const g = (a) => { let h = 7, t = 0; for (let s = 0; s < a.length; s++) { h = Math.imul(h ^ (a[s] | 0), 16777619); t += a[s] ?? 1 } return h + t }\nexport let m = () => g(A)`,
    'a deleted element': loop(`${word}; t += A[s] ?? 1`, `const A = [1.5, 2.5, 3.5, 4.5]\ndelete A[1]\n`),
    'a length grown': loop(`${word}; t += A[s] ?? 1`, `const A = [1.5, 2.5]\nA.length = 4\n`),
    'a stored undefined': loop(`${word}; t += A[s] ?? 1`, `const A = [1.5, 2.5, 3.5, 4.5]\nA[1] = undefined\n`),
    'a stored null': loop(`${word}; t += A[s] ?? 100`, `const A = [1.5, 2.5, 3.5, 4.5]\nA[2] = null\n`),
    'a row that may be null': `const R = [[1, 2], null, [3]]\nexport let m = () => { let n = 0, t = 0; for (let s = 0; s < R.length; s++) { n += R[s] ? R[s].length : 0; t += R[s] == null ? 10 : 0 } return n * 100 + t }`,
    'a row that may be a hole': `const R = new Array(4)\nR[0] = [1, 2]; R[2] = [3]\nexport let m = () => { let n = 0, t = 0; for (let s = 0; s < R.length; s++) { n += R[s] !== undefined ? R[s].length : 0; t += R[s] === undefined ? 10 : 0 } return n * 100 + t }`,
    // (where the element is always there the temp stays present)
    'a dense array': loop(`${word}; t += A[s] ?? 1`, `const A = [1.5, 2.5, 3.5, 4.5]\n`),
    'a typed array': loop(`${word}; t += A[s] ?? 1`, `const A = new Float64Array([1.5, 2.5, 3.5])\n`),
  }
  for (const [name, src] of Object.entries(programs)) {
    const want = oracle(src).m()
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) is(jz(src, { optimize }).exports.m(), want, `${name} @${optimize}`)
  }
})

// A loop that tests its counter against a length and stores at the counter
// stores inside the length only where its body runs none of the program's code
// between the two. A store through a setter runs it, as a read through a getter
// does, and so does an `Object.assign` whose target has one or whose source has
// the other: the code may leave another, shorter array under the name.
test('array holes: a store through an accessor between the length test and a counted store may leave a hole', () => {
  const swap = (decls, store) => `let ps = []
    const short = [{ x: -1 }, { x: -2 }]
    for (let i = 0; i < 8; i++) ps.push({ x: i })
    let reads = 0
    ${decls}
    export let m = () => { for (let i = 0; i < ps.length; i++) { ${store}; ps[i] = { x: i * 2 } } return ps.length + ':' + (short[3] === undefined) + ':' + (short[5] ? short[5].x : -1) + ':' + short.length }`
  const setter = `const o = { set v (x) { if (x === 5) ps = short } }`
  const programs = {
    'a member store': swap(setter, `o.v = i`),
    'a store under a computed key': swap(`${setter}\nlet key = 'v'`, `o[key] = i`),
    'Object.assign onto the setter\'s object': swap(setter, `Object.assign(o, { v: i })`),
    'Object.assign from a getter\'s object': swap(`const g = { get v () { if (reads++ === 5) ps = short; return 1 } }, t = {}`, `Object.assign(t, g)`),
  }
  for (const [name, src] of Object.entries(programs)) for (const optimize of levels(0, 1, 2, 3, 'size', 'speed'))
    is(jz(src, { optimize }).exports.m(), oracle(src).m(), `${name} @${optimize}`)
  // (onto the array itself: the call makes it longer, the cells between are holes)
  const grown = `const ps = []
    for (let i = 0; i < 8; i++) ps.push({ x: i })
    let told = false
    export let m = () => { for (let i = 0; i < ps.length; i++) { if (i === 2) Object.assign(ps, { 12: { x: 99 } }); if (i === 3) told = ps[10] === undefined; ps[i] = { x: i * 2 } } return ps.length + ':' + told }`
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) is(jz(grown, { optimize }).exports.m(), oracle(grown).m(), `onto the array @${optimize}`)
  // (from a host object: its getter calls back into the module)
  if (onWasi()) return
  const host = `let ps = []
    const short = [{ x: -1 }, { x: -2 }]
    for (let i = 0; i < 8; i++) ps.push({ x: i })
    export let swap = () => { ps = short; return 0 }
    export let m = (from) => { for (let i = 0; i < ps.length; i++) { const t = {}; Object.assign(t, from); ps[i] = { x: i * 2 } } return ps.length + ':' + (short[3] === undefined) + ':' + (short[5] ? short[5].x : -1) + ':' + short.length }`
  const run = (ex) => { let n = 0; return ex.m({ get v () { if (n++ === 5) ex.swap(); return 1 } }) }
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) is(run(jz(host, { optimize }).exports), run(oracle(host)), `from a host object @${optimize}`)
})

// `Object.assign` among plain objects, in a program with no accessor, stores
// slots and runs nothing: the counted store beside it stays inside the length,
// and a later read of the array tests for no hole.
test('array holes: Object.assign among plain objects leaves a counted store inside the length', () => {
  const src = `const ps = []
    for (let i = 0; i < 8; i++) ps.push({ x: i, y: 1, vx: 1 })
    export let renew = () => { for (let i = 0; i < ps.length; i++) { const p = ps[i], q = { x: p.x + p.vx, y: p.y }; Object.assign(q, { vx: p.vx }); ps[i] = q } return ps[0].x }
    export let m = () => { let s = 0; for (let i = 0; i < ps.length; i++) s += ps[i].x + ps[i].y; return s }`
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    is(got.renew() + got.m(), want.renew() + want.m(), `answers @${optimize}`)
  }
  for (const optimize of levels(2)) ok(!/__arr_value/.test(funcWat(compile(src, { optimize, wat: true }), 'm')), `no hole test in the read @${optimize}`)
})

// So does a typed array made of a count. One made of an array converts the
// array's elements, which is the program's code where an element has a valueOf.
test('array holes: a typed array made of a count leaves a counted store inside the length', () => {
  const src = `const qs = []
    for (let i = 0; i < 8; i++) { const p = new Float64Array(2); p[0] = i; qs.push(p) }
    export let renew = () => { for (let i = 0; i < qs.length; i++) { const q = new Float64Array(2); q[0] = qs[i][0] + 1; qs[i] = q } return qs[0][0] }
    export let m = () => { let s = 0; for (let i = 0; i < qs.length; i++) s += qs[i][0]; return s }`
  const made = `let ps = []
    const short = [{ x: -1 }, { x: -2 }]
    for (let i = 0; i < 8; i++) ps.push({ x: i })
    let n = 0
    const conv = [{ valueOf () { if (n++ === 5) ps = short; return 1 } }]
    export let converts = () => { let got = 0; for (let i = 0; i < ps.length; i++) { const t = new Float64Array(conv); got += t[0]; ps[i] = { x: i * 2 } } return got + ':' + ps.length + ':' + (short[3] === undefined) + ':' + (short[5] ? short[5].x : -1) + ':' + short.length }`
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    is(got.renew() + got.m(), want.renew() + want.m(), `answers @${optimize}`)
    is(jz(made, { optimize }).exports.converts(), oracle(made).converts(), `made of objects that convert @${optimize}`)
  }
  for (const optimize of levels(2)) ok(!/__arr_value/.test(funcWat(compile(src, { optimize, wat: true }), 'm')), `no hole test in the read @${optimize}`)
})

// `new Array(n)` is n holes (module/array.js `new.Array`): a literal count's are stores written out,
// up to eight; any other count's are one call's (`__arr_holes`), where a loop in line at every site
// cost its caller the engine's inlining of everything else. Every count answers as Node does, the
// edges of the function's rounds, pairs and odd slot among them.
test('array holes: `new Array(n)` is n holes at every count, a literal\'s written out and any other one call\'s', () => {
  const body = (make) => `const a = ${make}; let out = a.length * 1000
      for (let i = 0; i < a.length; i++) out += (a[i] === undefined ? 1 : 500) + (i in a ? 100 : 0)
      a[0] ??= 7; if (a.length) out += a[0] * 3
      return out + Object.keys(a).length`
  const LITS = 12
  const src = `${Array.from({ length: LITS }, (_, k) => `export function lit${k}() { ${body(`new Array(${k})`)} }`).join('\n')}
    export function any(n) { ${body('new Array(n)')} }
    export function two(n) { const a = new Array(n), b = new Array(n + 1); let out = 0
      for (let i = 0; i < a.length; i++) a[i] = i
      for (let i = 0; i < b.length; i++) out += b[i] === undefined ? 1 : 500
      for (let i = 0; i < a.length; i++) out += a[i]
      return out }`
  const COUNTS = [0, 1, 2, 3, 7, 8, 9, 15, 16, 17, 31, 63, 64, 65, 71, 72, 73, 127, 128, 129, 200]
  runCases(src, [...Array.from({ length: LITS }, (_, k) => [`lit${k}`, []]), ...COUNTS.map(n => ['any', [n]]), ...COUNTS.map(n => ['two', [n]])])
  if (onKernel()) return
  const wat = compile(src, { wat: true, optimize: 'speed' }), fills = (name) => funcWat(wat, name).split('(call $__arr_holes').length - 1
  is([0, 1, 4, 8].map(k => fills(`lit${k}`)), [0, 0, 0, 0], 'a literal count up to eight calls nothing for its holes')
  is([9, 11].map(k => fills(`lit${k}`)), [1, 1], 'a longer literal count calls')
  is([fills('any'), fills('two')], [1, 2], 'any other count calls, once an array')
})

// The function alone, on memory it must leave as it was but for the slots: every count across its
// rounds' start (64 slots), its pairs and its odd slot, at two alignments, in the speed tier's form
// (lanes) and the size tier's (a slot a store).
test('array holes: the fill writes its slots and no byte beside them', () => {
  if (onKernel()) return
  const src = 'export function f(n) { const a = new Array(n), b = new Array(n + 2); return a.length + b.length }'
  for (const optimize of ['speed', 'size']) {
    const fn = funcWat(compile(src, { wat: true, optimize }), '__arr_holes')
    is(/v128\.store/.test(fn), optimize === 'speed', `${optimize}: ${optimize === 'speed' ? 'two holes a store' : 'a slot a store'}`)
    const mod = new WebAssembly.Module(encodeWat(parseWat(`(module (memory (export "mem") 1) ${fn} (export "holes" (func $__arr_holes)))`)))
    const { mem, holes } = new WebAssembly.Instance(mod).exports
    const bytes = new Uint8Array(mem.buffer), cells = new BigUint64Array(mem.buffer), HOLE = 0x7FF87FFFFFFFFFFFn
    let bad = 0
    for (const at of [1024, 1032]) for (let n = 0; n <= 200; n++) {
      bytes.fill(0x11, 0, 4096)
      holes(at, n)
      for (let i = 0; i < n; i++) if (cells[at / 8 + i] !== HOLE) bad++
      for (let i = 0; i < 4096; i++) if ((i < at || i >= at + 8 * n) && bytes[i] !== 0x11) { bad++; break }
    }
    is(bad, 0, `${optimize}: every count from 0 to 200 at two alignments`)
  }
})

// An array literal's elision is a hole, and it stays one in the array a function returns: forEach,
// map, filter, reduce, some, every, indexOf, lastIndexOf, flat and for-in pass it by, find,
// findIndex, includes, join, for-of and spread read undefined there (ECMA-262 13.2.4.1 Array
// Initializer: an Elision advances the index and defines no element; 23.1.3 Array.prototype: the
// first group asks HasProperty of each index, the second Gets it). A function whose every return
// is a literal of one width hands its elements back as so many values and its caller builds the
// array of them: a value is no hole, so the elision came back `undefined` below the level that
// inlines the function, and each of the first group visited it (prepare/handlers.js returnArity:
// a literal with an elision has no such width).
const RETURNED = `
  const lit = () => [{ a: 1 }, , { a: 3 }]
  const cnt = () => { const a = new Array(3); a[0] = { a: 1 }; a[2] = { a: 3 }; return a }
  const nums = () => [1, , 3]
  const numsC = () => { const a = new Array(4); a[0] = 1; a[3] = 4; return a }
  export const mapLit = () => lit().map(r => r.a).join()
  export const mapCnt = () => cnt().map(r => r.a).join()
  export const forEachLit = () => { let s = 0; lit().forEach(r => { s += r.a }); return s }
  export const forEachCnt = () => { let s = 0; cnt().forEach(r => { s += r.a }); return s }
  export const filterLit = () => lit().filter(r => r.a > 0).length
  export const reduceLit = () => lit().reduce((s, r) => s + r.a, 0)
  export const someLit = () => lit().some(r => r.a === 3)
  export const everyLit = () => lit().every(r => r.a > 0)
  export const findLit = () => lit().find(r => r === undefined) === undefined
  export const findIdxLit = () => lit().findIndex(r => r === undefined)
  export const mapNums = () => nums().map(x => x * 2).join()
  export const mapNumsC = () => numsC().map(x => x * 2).join()
  export const forEachNums = () => { let n = 0; nums().forEach(() => { n++ }); return n }
  export const forEachNumsC = () => { let n = 0; numsC().forEach(() => { n++ }); return n }
  export const filterNums = () => nums().filter(() => true).length
  export const filterNumsC = () => numsC().filter(() => true).length
  export const reduceNums = () => nums().reduce((s, x) => s + x, 0)
  export const reduceNumsC = () => numsC().reduce((s, x) => s + x, 0)
  export const reduceCount = () => numsC().reduce((n) => n + 1, 0)
  export const someNums = () => nums().some(x => x === undefined)
  export const everyNums = () => nums().every(x => x !== undefined)
  export const indexOfNums = () => nums().indexOf(undefined)
  export const includesNums = () => nums().includes(undefined)
  export const joinNums = () => nums().join('-')
  export const findIdxNums = () => nums().findIndex(x => x === undefined)
  export const ofNums = () => { let n = 0; for (const x of nums()) if (x === undefined) n++; return n }
  export const spreadNums = () => [...nums()].length
  export const mapLen = () => numsC().map(x => x).length
  export const keysNums = () => { let s = ''; for (const k in nums()) s += k; return s }
  export const sortNums = () => numsC().sort().join()
  export const reverseNums = () => nums().reverse().join()
  export const flatNums = () => [nums(), numsC()].flat().length
  export const lastIdx = () => nums().lastIndexOf(undefined)`

test('array holes: the literal a function returns keeps its elision a hole', () => {
  const host = oracle(RETURNED)
  for (const optimize of levels(0, 1, 2, true, 3, 'size', 'speed')) {
    const wasm = jz(RETURNED, { optimize }).exports
    for (const name of Object.keys(host)) is(wasm[name](), host[name](), `${name}() at ${JSON.stringify(optimize)}`)
  }
})

// A key that rises from 0 by steps names no property (src/summary/index.js `noteStoreIndex`): the store
// leaves the array's reads as elements, holes among them. One that grows by a product may pass every
// index, and what it stored past them is read back by its name.
test('array holes: a store under a count that rises keeps the holes and files no property', () => {
  runCases(`class Row { constructor(k) { this.k = k } }
    const read = (x) => x === undefined ? 1000 : x === null ? 5000 : typeof x === 'object' ? x.k : x.length ?? x
    const total = (a, n) => { let s = 0; for (let i = 0; i < n; i++) s += read(a[i]); return s + (a[-1] === undefined ? 0 : 0.5) }
    export const rows = (n, gap) => { const a = []; for (let i = 0; i < n; i++) if (i % gap !== 2) a[i] = new Row(i); return [total(a, n + 1), a.length, Object.keys(a).length] }
    export const until = (n) => { const a = []; let k = 0; while (k * k < n) { a[k] = 'w' + k; k++ } return [total(a, k + 1), a.length, Object.keys(a).length] }
    export const own = (n) => { const a = []; let k = 2; for (let i = 0; i < n; i++) { a[k] = i; k = k * k } return [a[4294967296], Object.keys(a).length, a.length] }
    export const either = (n, w) => { const a = [], b = [7]; let c = 5; if (w) c = a; else c = b; let k = 2; for (let i = 0; i < n; i++) { c[k] = i; k = k * k } return [a[4294967296], b[4294967296], Object.keys(a).length, a.length, b.length] }
    const put = (a, k, v) => { a[k] = v }
    export const shared = (n) => { const a = [], b = []; for (let i = 0; i < n; i++) put(a, i, i); put(b, n - 9, 4); put(b, n / 4, 6); return [a[1], b[-4], b[1.25], Object.keys(b).length, a.length, b.length] }`,
  [['rows', [9, 4]], ['rows', [9, 20]], ['until', [20]], ['own', [6]], ['own', [4]], ['either', [6, true]], ['either', [6, false]], ['shared', [5]]])
})

test('array holes: a merge of two arrays that change places reads their cells as elements', () => {
  const src = `class Row { constructor(k, w) { this.k = k; this.w = w } }
    const make = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(new Row(i * 7 % 13, i)); return a }
    const merge = (from, to, mid, hi) => { let i = 0, j = mid, k = 0; while (i < mid && j < hi) { if (from[i].k <= from[j].k) { to[k] = from[i]; i++ } else { to[k] = from[j]; j++ } k++ } return k }
    export const f = (n) => { let a = make(n), b = a.slice(), s = 0; for (let w = 0; w < 5; w++) { s = s * 31 % 1000003 + merge(a, b, n >> 1, n); const t = a; a = b; b = t } return s * 1000 + a[1].w }`
  runCases(src, [['f', [12]], ['f', [31]]])
  is(compile(src, { optimize: 'speed', wat: true }).includes('$__arr_prop'), false, 'no read asks for a property')
})
