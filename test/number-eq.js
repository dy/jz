// A strict equality whose operands the summary holds to numbers or missing
// values (an element read a parameter array may not hold) compares inline: a
// bit-equal pair is equal unless it is the NaN, else the numbers decide. The
// helper's kind dispatch is for operands that may be strings or objects.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'

const fnText = (text, name) => funcWat(text, name + '$exp', name)

const src = `const A = [1, 2, NaN, -0, 5], B = [1, 3, NaN, 0]
  const same = (a, b, i, j) => a[i] === b[j]
  const differ = (a, b, i, j) => a[i] !== b[j]
  export const f = (i, j) => same(A, B, i, j) ? 1 : 0
  export const g = (i, j) => differ(A, B, i, j) ? 1 : 0`

// [i, j, why]
const pairs = [
  [0, 0, 'equal numbers'], [1, 1, 'different numbers'], [2, 2, 'the NaN against itself'],
  [3, 3, '-0 against 0'], [9, 9, 'two reads past the end'], [9, 0, 'a read past the end against a number'],
  [4, 9, 'a number against a read past the end'], [2, 9, 'the NaN against a read past the end'],
  [0.5, -1, 'fractional and negative keys'], [NaN, Infinity, 'nonfinite keys'],
  ['0', '0', 'numeric property names'], ['length', 'length', 'array lengths'],
]

test('number equality: every pair answers what the host answers', () => {
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const wasm = run(src, { optimize })
    for (const [i, j, why] of pairs) {
      is(wasm.f(i, j), host.f(i, j), `=== ${why} at ${optimize}`)
      is(wasm.g(i, j), host.g(i, j), `!== ${why} at ${optimize}`)
    }
  }
})

test('number equality: the compare is inline, the helper is not called', () => {
  // Unconstrained property keys can read methods as well as numeric elements.
  // Subtraction supplies the numeric-key premise without truncating fractions.
  const numeric = src.replaceAll('a[i]', 'a[i - 0]').replaceAll('b[j]', 'b[j - 0]')
  const host = oracle(numeric)
  const wasm = run(numeric, { optimize: 2 })
  for (const [i, j, why] of pairs) {
    is(wasm.f(i, j), host.f(i, j), `numeric === ${why}`)
    is(wasm.g(i, j), host.g(i, j), `numeric !== ${why}`)
  }
  const text = wat(numeric, { optimize: 2 })
  ok(!/call \$__eq_strict/.test(text), 'no strict-equality helper call in the module')
  const body = fnText(text, 'f')
  ok(/f64\.eq/.test(body), 'the numbers compare as f64')
})

test('number equality: missing-only and nullish operands preserve all four comparisons', () => {
  const code = `const bytes = new Uint8Array([1, 2])
    const floats = new Float64Array([NaN, -0, 1])
    const mixed = [1, null, undefined, NaN, -0]
    const holes = [1, , 2]
    ${['bytes', 'floats', 'mixed', 'holes'].flatMap((a, i) =>
      ['bytes', 'floats', 'mixed', 'holes'].map((b, j) => `
        export let f${i}${j} = (i, j) => {
          const x = ${a}[i | 0], y = ${b}[j | 0]
          return (x === y ? 1 : 0) | (x !== y ? 2 : 0) | (x == y ? 4 : 0) | (x != y ? 8 : 0)
        }`)).join('\n')}`
  const host = oracle(code)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = run(code, { optimize })
    for (const name of Object.keys(host)) for (let i = -1; i < 6; i++) for (let j = -1; j < 6; j++)
      is(wasm[name](i, j), host[name](i, j), `${name}(${i}, ${j}) at ${optimize}`)
  }
})

// No value but a Number equals a Number, and none but its own atom a missing one, whatever the other side is: a search
// for a value nobody kinds asked the helper at every element.
test('number equality: a Number or a missing element beside a value of no known kind asks no helper', () => {
  const code = `const xs = [3, NaN, , undefined, null, -0, 5], fs = new Float64Array([3, NaN, 5])
    export const far = (m) => { let i = 0; while (i < xs.length && xs[i] !== m) i++; return i }
    export const all = (m) => { let n = 0; for (let i = 0; i < xs.length; i++) n = n * 2 + (m === xs[i] ? 1 : 0); return n }
    export const at = (m) => { for (let i = 0; i < 4; i++) if (fs[i] === m) return i; return -1 }`
  const sought = [3, NaN, undefined, null, 0, -0, 5, 7, 'a', '3', 'a text of some length', true, false]
  const host = oracle(code)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = run(code, { optimize })
    for (const name of ['far', 'all', 'at']) for (const m of sought) is(wasm[name](m), host[name](m), `${name}(${String(m)}) at ${optimize}`)
  }
  for (const optimize of [0, 2]) ok(!/call \$__eq/.test(wat(code, { optimize })), `the comparison is the site's own at ${optimize}`)
})

// Loosely, a value of any other kind converts, in the helper; a present Number beside an element that may be missing is
// compared where it stands.
test('number equality: loosely a Number is compared ahead of the helper that converts', () => {
  const sought = "[3, NaN, 0, -0, 7, '3', '', ' 5 ', 'a', null, undefined, true, false, 5n, 0n, [1], ['5'], { valueOf() { return 1 } }]"
  const code = `const xs = [3, NaN, , 0, undefined, 5, null, 1], M = ${sought}
    export const f = (k) => { const m = M[k]; let n = 0; for (let i = 0; i < 8; i++) n = n * 2 + (xs[i] == m ? 1 : 0); return n }
    export const g = (k) => { const m = M[k]; let i = 0; while (i < 8 && m != xs[i]) i++; return i }`
  const host = oracle(code)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = run(code, { optimize })
    for (const name of ['f', 'g']) for (let k = 0; k < 18; k++) is(wasm[name](k), host[name](k), `${name}(${k}) at ${optimize}`)
  }
  const text = wat(code, { optimize: 0 }), body = funcWat(text, 'f')
  ok(/\(f64\.eq \(local\.get (\$[^\s()]+)\)\s*\(local\.get \1\)\)\s*\(then\s*\(f64\.eq/.test(body), 'a Number is told by its own test')
})

test('number equality: operands evaluate once in order before the missing comparison', () => {
  const code = `const a = new Float64Array([NaN, -0, 1]); let trace = 0
    const left = i => { trace = trace * 10 + 1; return a[i] }
    const right = i => { trace = trace * 10 + 2; return a[i] }
    export let f = (i, j) => { trace = 0; const same = left(i|0) === right(j|0); return trace * 10 + (same ? 1 : 0) }`
  const host = oracle(code)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = run(code, { optimize })
    for (const [i, j] of [[0, 0], [1, 1], [2, 2], [5, 5], [5, 2]])
      is(wasm.f(i, j), host.f(i, j), `once and in order at ${optimize}`)
  }
})

test('number equality: numeric reads test undefined without a null comparison', () => {
  const text = wat(`const a = new Float64Array([1, NaN])
    export let f = (i, j) => a[i|0] === a[j|0] ? 1 : 0`, { optimize: 0 })
  const body = funcWat(text, 'f')
  ok(/f64\.eq/.test(body), 'NaN still compares as a number')
  is((body.match(/i64\.eq/g) || []).length, 2, 'one undefined check per operand')
})

test('number equality: a name beside itself is unequal only as a NaN, and calls no helper', () => {
  // `x !== x` of a value of any kind: a present Number's NaN of any bits, a
  // numeric NaN of a generic carrier (comparisons.js emitLooseEq).
  const code = `const isnan = (x) => x !== x, same = (x) => x === x, loose = (x) => [x == x, x != x]
    export const f = () => [[NaN, 1, 'a', undefined, null, [1], 0 / 0, true, 5n].map(isnan), [NaN, 1, 'a', {}, -0].map(same), loose(NaN), loose(null)]
    export const g = () => { const t = new Float64Array(1), w = new Uint32Array(t.buffer); w[1] = 0x7FF80002; const v = t[0]; return v !== v }`
  const host = oracle(code)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = run(code, { optimize })
    is(wasm.f(), host.f(), `f at ${optimize}`)
    is(wasm.g(), host.g(), `g at ${optimize}`)
  }
  const body = funcWat(wat(code, { optimize: 0 }), 'isnan')
  ok(body && !/__eq/.test(body), 'no dynamic comparison')
})

// `==` converts: a number's high bits, and an object's layout id, can spell the mark of a canonical string constant
// (optimize/peephole.js), and the answer is still the conversion's.
test('number equality: a number or an object beside a long constant compares by its text', () => {
  const numbers = [1245185, 1245185.125, 5000015, 10000030, 1234567, 1e21, -1245185.5]
  const code = numbers.map((n, i) => `export const n${i} = (x) => [x == '${n}', x != '${n}', '${n}' == x, x === '${n}'].join()`).join('\n') + `
    const all = [{ a: 1 }, { b: 1 }, { c: 1 }, [1, 2, 3, 4], /abcdefg/g, new Date(0), 'q']
    export const o = (k) => { const x = all[k]; return [x == '[object Object]', x == '1,2,3,4', '/abcdefg/g' == x, x != '[object Object]'].join() }`
  const host = oracle(code)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const wasm = run(code, { optimize })
    numbers.forEach((n, i) => { for (const x of [n, String(n), n + 1]) is(wasm['n' + i](x), host['n' + i](x), `${n} at ${optimize}`) })
    for (let k = 0; k < 7; k++) is(wasm.o(k), host.o(k), `value ${k} at ${optimize}`)
  }
})

// Strict equality of values of any kind, by their bits where those tell: a value of each kind beside every other, held
// where nothing says which it is, and beside a name whose kind is known. The moved ones grew after another name held them.
test('strict equality: every pair of kinds answers what the host answers, its kinds known or not', () => {
  const made = {
    zero: '0', minus: '-0', one: '1', half: '0.5', nan: 'NaN', big: '2 ** 53', inf: '1 / 0',
    empty: "''", short: "'ab'", shortMade: "'a' + tail", long: "'a text of some length'", longMade: "'a text of some ' + word", digits: "'1'",
    yes: 'true', no: 'false', nil: 'null', none: 'undefined',
    object: '{ v: 1 }', like: '{ v: 1 }', instance: 'new C(1)', list: '[1, 2]', listLike: '[1, 2]', moved: 'grown', fn: '() => 1', fn2: '(x) => x', named: 'helper',
    map: 'new Map([[1, 2]])', set: 'movedSet', date: 'new Date(5)', regex: '/a/g', typed: 'new Uint8Array(3)', view: 'new Float64Array(2).subarray(1)', buffer: 'new ArrayBuffer(8)',
    symbol: "Symbol('s')", bigint: '5n', bigintLike: '2n + 3n', wide: '(1n << 62n) + 1n', wideLike: '(1n << 62n) + 1n', error: "new Error('x')", promise: 'Promise.resolve(1)',
  }
  const names = Object.keys(made)
  const src = `class C { constructor(v) { this.v = v } }
    const tail = String.fromCharCode(98), word = ['len', 'gth'].join(''), helper = (x) => x + 1
    const grown = [0], movedSet = new Set(), first = [grown, movedSet]
    for (let i = 0; i < 300; i++) { grown.push(i); movedSet.add(i) }
    ${names.map(n => `const _${n} = ${made[n]}`).join('\n    ')}
    const V = [${names.map(n => '_' + n).join(', ')}], W = V.slice()
    W.push(first[0], first[1])
    export const size = () => W.length
    const same = (a, b) => a === b, differ = (a, b) => a !== b
    export const eq = (i, j) => (same(V[i], W[j]) ? 1 : 0) + (differ(V[i], W[j]) ? 2 : 0)
    ${names.map(n => `export const is_${n} = (j) => (W[j] === _${n} ? 1 : 0) + (_${n} === W[j] ? 2 : 0) + (W[j] !== _${n} ? 4 : 0)`).join('\n    ')}`
  const host = oracle(src), n = host.size()
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const wasm = run(src, { optimize }), wrong = []
    for (let i = 0; i < names.length; i++) for (let j = 0; j < n; j++) {
      const other = names[j] ?? (j === names.length ? 'the moved list' : 'the moved set')
      if (wasm.eq(i, j) !== host.eq(i, j)) wrong.push(`${names[i]} beside ${other}`)
      if (wasm['is_' + names[i]](j) !== host['is_' + names[i]](j)) wrong.push(`known ${names[i]} beside ${other}`)
    }
    is(wrong.join('; '), '', `${names.length * n} pairs at ${optimize}`)
  }
})

test('strict equality: beside an object, or none, no helper is asked', () => {
  if (belowOpt(1)) return
  const text = wat(`class N { constructor(k) { this.k = k; this.next = null } }
    const head = new N('a'), second = new N('b')
    head.next = second
    export const link = (on) => { head.next = on ? second : null }
    export const f = (x) => x === head.next
    export const g = (x) => x !== head.next`, { optimize: 2 })
  for (const name of ['f', 'g']) ok(!fnText(text, name).includes('$__eq_strict'), name)
})
