// Whether a value is there. null and undefined are boxed with no address, and what lies in memory (an object, an array, a
// typed array, a dictionary, a Map, a Set) is boxed with one, never zero: beside those kinds alone, the word an address is
// in tells the missing ones (src/ir/sentinels.js isNullish, isMissing). A function without a cell, the empty string and a
// truth value hold a zero there too, so a value that may be one of them is asked by its whole box.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'

const SETUP = `class E {}
  class P { constructor(a) { this.a = a } m() { return 1 } }
  const n = [3], key = (i) => 'k' + i`
// a value of each kind, as the source of one
const VALUES = {
  'an object': '{ a: 1 }', 'an empty object': '{}', 'an instance': 'new P(2)', 'an instance of nothing': 'new E()',
  'an array': '[1, 2]', 'an empty array': '[]', 'an array of holes': 'new Array(2)', 'a typed array': 'new Float64Array(2)', 'an empty typed array': 'new Uint8Array(0)',
  'a view': 'new Float64Array(4).subarray(1)', 'a dictionary': '(() => { const d = {}; d[key(1)] = 1; return d })()',
  'a Map': 'new Map([[1, 2]])', 'an empty Map': 'new Map()', 'a Set': 'new Set([1])',
  'a function of no cell': '((x) => x)', 'a closure': '((k) => () => k)(n[0])', 'a class': 'P',
  'a string': "'ab'", 'the empty string': "''", 'a long string': "('longer than a word ' + n[0])",
  zero: '0', 'a number': '1.5', 'not a number': 'NaN', 'minus zero': '-0', 'the truth': 'true', 'a falsehood': 'false', 'a BigInt': '5n', 'no BigInt': '0n',
  'a Date': 'new Date(5)', 'a regular expression': '/a/g', 'an Error': "new Error('e')", 'a buffer': 'new ArrayBuffer(8)',
}
// where the value is held, and read back as \`v\` by \`i\`: 0 the value, 1 null, 2 undefined (a hole or a key the dictionary lacks where one can be)
const HELD = {
  'a local': (v) => `let v = ${v}; if (i === 1) v = null; if (i === 2) v = undefined`,
  'a field': (v) => `const o = { h: i === 0 ? ${v} : null }; if (i === 2) o.h = undefined; const v = o.h`,
  'an element': (v) => `const xs = [${v}, null, , 0]; xs.length = 3; const v = xs[i]`,
  'an entry': (v) => `const m = new Map([[0, ${v}], [1, null]]), v = m.get(i)`,
  'an argument': (v) => `const v = i === 2 ? through() : through(i === 1 ? null : ${v})`,
}
const ASKED = `[!v, v == null, v != null, null == v, v === null, v === undefined, v !== null, (v ?? 7) === v, v ? 1 : 0, (v && 1) === 1,
    (v || 9) === 9, v !== undefined && v !== null ? 1 : 0, v?.a === undefined, typeof v].join() + (() => { let r = 0; while (v) { r++; break } if (!v) r += 2; return r })()`
const THROWS = '(() => { try { v.zz; return 0 } catch (e) { return e instanceof TypeError } })()'

for (const [where, hold] of Object.entries(HELD)) test(`missing value: ${where} of each kind, null and undefined among its values`, () => {
  const names = Object.keys(VALUES)
  const src = `${SETUP}\n  const through = (x) => x\n` + names.map((name, k) => `  export const f${k} = (i) => { ${hold(VALUES[name])}\n    return ${ASKED} + ${THROWS} }`).join('\n')
  const host = oracle(src)
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const wasm = run(src, { optimize }), shown = []
    names.forEach((name, k) => { for (let i = 0; i < 3; i++) { const got = wasm['f' + k](i), want = host['f' + k](i); if (got !== want) shown.push(`${name} ${i}: ${got} for ${want}`) } })
    is(shown.join('\n') || 'none differs', 'none differs', `at ${optimize}`)
  }
})

test('missing value: a kind alone, so that nothing else widens what holds it', () => {
  const shown = []
  for (const [name, v] of Object.entries(VALUES)) {
    const src = `${SETUP}\n  let head = null\n  export const f = (i) => { head = i === 0 ? ${v} : null; const v = head; return ${ASKED} + ${THROWS} }`
    const host = oracle(src)
    for (const optimize of levels(2, 'speed')) {
      const wasm = run(src, { optimize })
      for (let i = 0; i < 2; i++) { const got = wasm.f(i), want = host.f(i); if (got !== want) shown.push(`${name} ${i} at ${optimize}: ${got} for ${want}`) }
    }
  }
  is(shown.join('\n') || 'none differs', 'none differs')
})

test('missing value: a walk of a chain asks each link by one comparison of its word', () => {
  if (belowOpt(1)) return
  const src = `class N { constructor(v, next) { this.v = v; this.next = next } }
    export const f = (n) => { let head = null; for (let i = 0; i < n; i++) head = new N(i, head); let s = 0; for (let e = head; e; e = e.next) s += e.v; return s }
    export const g = (n) => { let head = null; for (let i = 0; i < n; i++) head = new N(i, head); let e = head, s = 0; while (e.next != null) { s += e.v; e = e.next } return s }`
  const host = oracle(src), wasm = run(src, { optimize: 'speed' }), text = wat(src, { optimize: 'speed' })
  for (const n of [1, 2, 9]) { is(wasm.f(n), host.f(n)); is(wasm.g(n), host.g(n)) }
  for (const name of ['f', 'g']) ok(!/i64\.(eq|ne) .*0x7FF8000[12]00000000/i.test(funcWat(text, name).replace(/\s+/g, ' ')), `${name}: no comparison with a missing value's box`)
})
