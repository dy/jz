// A value's tag is asked of a box alone (layout.js `ptrTagWat`, the runtime's `__ptr_type`). A
// Number's mantissa has bits where a box holds its tag, and a kind test that read them there took
// the Number for what the bits spelled: 42 for a closure, whose call then ran whatever the table
// held at the index its other bits named, or trapped; 2.25 and a little for an array, whose element
// read loaded from the address its low word named. The tag of bits that are no box is past every
// tag, so no test of a kind holds of them.
//
// Each program reads through a value of an array that holds Numbers of every tag's pattern (the
// five top bits of the mantissa, the low word zero and not, both signs) beside a string, null and
// an array: a call, an index, a length, a field, a store, a spread, a loop, `in`, `typeof`,
// `instanceof`, each as Node answers it. (A builtin's method of a name another kind has, `x.push(1)`
// on such a value, is not asked here: it runs the builtin where JavaScript throws, an open gap.)
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { oracle, jz } from './util.js'
import { levels } from './_matrix.js'

const VALUES = []
for (let t = 0; t < 32; t++) for (const v of [2 + t / 16, 2 + t / 16 + 2 ** -30, -(2 + t / 16 + 2 ** -30)]) VALUES.push(v)
const OTHERS = ["'str'", 'null', '[7, 8]']
const USES = {
  call: 'x(1)', optCall: 'x?.(1)', index: 'x[0]', index1: 'x[1]', optIndex: 'x?.[0]', length: 'x.length', field: 'x.v', size: 'x.size',
  typeofIt: 'typeof x', isArray: 'Array.isArray(x)', instMap: 'x instanceof Map', has: "'v' in x", keys: 'Object.keys(x).length',
  spread: '[...x].length', forOf: '(() => { let s = 0; for (const e of x) s += e; return s })()', store: '(x[0] = 5, 1)', storeField: '(x.v = 5, 1)',
  str: 'String(x)', add: 'x + 1', eq: 'x === x', json: 'JSON.stringify(x)', slice: 'x.slice(0)', at: 'x.at(0)',
}
const SRC = `const VS = [${VALUES.join(', ')}, ${OTHERS.join(', ')}]
const show = (r) => r === undefined ? 'undef' : r === null ? 'null' : typeof r === 'function' ? 'fn' : typeof r === 'object' ? 'obj' : '' + r
${Object.entries(USES).map(([name, e]) => `export let ${name} = (i) => { const x = VS[i]; return show(${e}) }`).join('\n')}`
const answer = (f, i) => { try { return String(f(i)) } catch (e) { return 'throws ' + e.constructor.name } }

test('box tags: a Number whose bits spell a tag is read as a Number', () => {
  const N = VALUES.length + OTHERS.length
  // (Node itself: a call of a Number throws, an index of one reads undefined)
  is(answer(oracle(SRC).call, 0), 'throws TypeError')
  is(answer(oracle(SRC).index, 0), 'undef')
  for (const optimize of levels(0, 2, 3, 'size')) {
    // (a module each: the stores write the array the reads read)
    const got = jz(SRC, { optimize }).exports, want = oracle(SRC)
    const bad = []
    for (const name of Object.keys(USES)) for (let i = 0; i < N; i++) {
      const g = answer(got[name], i), w = answer(want[name], i)
      if (g !== w) bad.push(`${name} of ${i < VALUES.length ? VALUES[i] : OTHERS[i - VALUES.length]}: ${g} for Node's ${w}`)
    }
    is(bad.length, 0, `at ${JSON.stringify(optimize)}: ${Object.keys(USES).length} reads of ${N} values, ${bad.length} differing from Node's${bad.length ? ': ' + bad.slice(0, 4).join('; ') : ''}`)
  }
})

test('box tags: a member that holds a Number is no function to call, whatever else the program calls', () => {
  // (a closure in the table, so an index the Number's bits name finds one: the call answered 1.9e-306)
  const rows = [
    `const rs = [{ m: 42, v: 1 }, { v: 2 }]
     export let f = (n) => { const r = rs[n & 1]; try { return '' + r.m(1) } catch (e) { return e instanceof TypeError ? 'TypeError' : 'other' } }`,
    `class K { constructor(v) { this.v = v; this.m = (d) => v * 7 } m(d) { return 1 } }
     const rs = [new K(3), { m: 42, v: 1 }]
     export let f = (n) => { const r = rs[n & 1]; try { return '' + r.m(1) } catch (e) { return e instanceof TypeError ? 'TypeError' : 'other' } }`,
    // a function's `call`, `apply` and `bind` handed a receiver that is none (module/function.js)
    ...['call.call(g, null, 1)', 'apply.call(g, null, [1])', 'bind.call(g, null)(1)'].map(use => `const fs = [(a) => a + 1, 42.5, 3.25]
     const call = ((a) => a).call, apply = ((a) => a).apply, bind = ((a) => a).bind
     export let f = (n) => { const g = fs[n % 3]; try { return '' + ${use} } catch (e) { return e instanceof TypeError ? 'TypeError' : 'other' } }`),
  ]
  for (const src of rows) {
    const want = oracle(src)
    for (const optimize of levels(0, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports
      for (const n of [0, 1, 2]) is(answer(got.f, n), answer(want.f, n), `f(${n}) at ${JSON.stringify(optimize)}: ${src.slice(0, 50)}`)
    }
  }
  ok(true)
})
