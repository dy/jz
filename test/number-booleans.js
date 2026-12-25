// A Boolean kept in a variable of numbers, no read of which tells the two apart, is its number
// (src/compile/plan/number-booleans.js). Each spelling of the write and each reader against Node.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'

const HEAP = 'const o = new Int32Array([5, -1, 0, 2147483647, -2147483648, 77, 1, 9]), m = new Int32Array(8); '
const ARGS = [-1, 0, 1, 2, 3.5, 7, 8, -2147483648].flatMap(i => [0, 1, 4, 5].map(n => [i, n]))
const agrees = (table) => {
  for (const [name, src] of Object.entries(table)) {
    const f = oracle(src).f, want = ARGS.map(a => f(...a))
    for (const optimize of levels(0, 2, 'size', 'speed')) {
      const got = run(src, { optimize }).f, at = ARGS.findIndex((a, i) => !Object.is(got(...a), want[i]))
      is(at < 0 ? '' : `f(${ARGS[at]}) = ${got(...ARGS[at])}, not ${want[at]}`, '', `${name} at ${optimize}`)
    }
  }
}
const f = (body, before = '') => `${HEAP}${before} export const f = (i, n) => { ${body} }`
const loop = (body, last = 's + c') => f(`let c = 0, a = o[i], b = o[n], s = 0; for (let k = 0; k < 9; k++) { ${body} } return ${last}`)

const WRITES = {
  'a carry': loop('const x = a + s | 0; c = x >>> 0 < a >>> 0; s = b + c | 0; a = x ^ b; m[k & 7] = c; c = m[s & 7]'),
  'a carry read where it is written': loop('const x = a + s | 0; b = (c = x >>> 0 < a >>> 0) + b | 0; s = b - c | 0; c = s & 3; a = x ^ c'),
  'one Boolean in two names': loop('let d = 4; d = c = a >>> 0 > b >>> 0; s = (s << 1) + d - c | 0; c = s + (d ? 2 : 3); a = a + c | 0; d = a; b ^= d'),
  'a negation, a literal, a choice': loop('c = !a; s = s * 3 + c | 0; c = k > 4 ? a < b : 7; s = s + c | 0; if (s & 1) c = true; else c = 6; s ^= c; a = s; c -= 1'),
  'a declaration': f('let c = i < n; let s = c * 3; c = s + n; return c - 0.5'),
  'compared, counted, rounded': loop('c = a < b; if (c > 0) s++; if (c == 1) s += 2; if (c != 0) s += 4; s += Math.max(c, 0.5); c = c + 2; c++; s += c / 4; a = s & 7; c = b & 3'),
  'given to a parameter': f('let s = 0; for (let k = 0; k < 9; k++) s = h(s + k | 0, o[k & 7] < n) + h(k, 5) | 0; return s', 'let depth = 0; const h = (x, y) => { let z = x; for (let q = 0; q < 3; q++) z = Math.imul(z, 31) + y | 0; if (depth < 1) { depth++; z = z + h(z, y) | 0; depth-- } return z ^ y };'),
  'in a variable of the module': f('let r = 0; carry = 0; for (let k = 0; k < 9; k++) r = add(r, o[k & 7]) + carry | 0; carry = 5; return r + carry', 'let carry = 0; const add = (x, y) => { const z = x + y | 0; carry = z >>> 0 < x >>> 0; return z };'),
  'in a closure': f('let c = 3; const set = (x) => { c = x < n }, get = () => c * 2; let s = get(); set(i); s += get() * 10; c = 8; return s + get() * 100'),
  'beside a missing element': f('let c = o[i]; let s = c + 1; c = s < n; s = s * 10 + c; c = o[n]; return s + c'),
}
// Each reader of one that tells `true` from 1, or a missing value from NaN.
const READS = {
  'identity': 'c === true ? 1 : c === 1 ? 2 : c !== false ? 3 : 4', 'its type': 'typeof c', 'a string joined': '"" + c', 'a template': '`${c}`', 'a key': '({ true: 1, 1: 2, false: 3, 0: 4 })[c]', 'handed out': 'c',
  'an element': '[c, 1].join()', 'a member': 'JSON.stringify({ c })', 'a string of it': 'String(c)', 'a choice of it': 'c || "none"', 'another name': '(d = c, d)', 'a switch': '(() => { switch (c) { case true: return 1; case 1: return 2; case false: return 3 } return 4 })()',
  'a set': 'new Set([1, 0]).has(c)', 'a sum with an argument': 'c + (n > 2 ? "s" : 1)', 'a search': '[1, 0].indexOf(c)', 'a test for none': 'c == null', 'a default': 'c ?? 5',
}
test('number booleans: each spelling of the write', () => agrees(WRITES))
test('number booleans: a reader that tells keeps it', () => agrees(Object.fromEntries(Object.entries(READS).flatMap(([name, read]) =>
  ['c = i < n', 'c = n < 2 ? i < n : o[i]', 'c = n > 2 ? 1 : i > 0'].map((write, k) => [`${name} ${k}`, f(`let c = o[n] + 1, d = 0; if (i != 3.5) ${write}; else c = undefined; return ${read}`)])))))
test('number booleans: what holds a carry is a word', () => {
  if (belowOpt(2)) return
  for (const name of ['a carry', 'a carry read where it is written', 'one Boolean in two names']) for (const optimize of [2, 'size', 'speed']) {
    const text = funcWat(wat(WRITES[name].replace('=> { ', '=> { i = i | 0; n = n | 0; '), { optimize }), 'f')
    ok(!text.includes('$__to_num'), `${name} at ${optimize}: no box is asked what it holds`)
  }
})
// (a predicate answers `true` or a length; the string read beside it brings the conversion of any value into the program)
const STEPS = `const text = '12a4', is = [(c) => c > 2, (c) => c > 5 ? 2 : c > 2, (c) => c > 4 ? 3 : c > 0];
  export const f = (i, n) => { let at = 0, l = 0, s = +text[n & 3]; const of = is[n % 3]; while (l = of(o[at & 7])) { at += l; s = s * 3 + l; if (at > 20) break } return (s === s ? s : 0.5) + at }`
test('number booleans: a number or a Boolean and nothing else is told in place', () => {
  agrees({ 'a length or true': HEAP + STEPS })
  if (belowOpt(2)) return
  for (const optimize of [2, 'speed']) is(funcWat(wat(HEAP + STEPS, { optimize: optimize === 2 ? { level: 2, watr: false } : { level: optimize, watr: false } }), 'f').split('$__to_num').length - 1, 1, `the string's alone at ${optimize}`)
})
