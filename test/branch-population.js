// What a test leaves of the names in it, where it held and where it failed (type/interval-proof.js `branch`): each form a
// test takes, in each place a test stands, each program answering what Node answers.
//
// A program steps one name, a word, a Number or whatever the host gave, through the place; what stands behind the test reads
// elements at the name and past it, multiplies it out of a word, tells its zeros apart. A hull the test does not
// prove shows as an element read outside its array, a product wrapped or a -0 lost.
import test from 'tst'
import { population, sampled } from './_population.js'
import { levels } from './_matrix.js'

const TESTS = [
  'i > 3', 'i + 1 < 6', '6 >= i - 1', '2 * i < 9', 'i * 3 >= 6', '(i & 3) === 2', '(i & 1) !== 0', 'i & 4', 'i', '!i', 'i !== 0', 'i == 2', '(i | 0) < 5',
  'i--', '--i', 'i++ < 5', 'i-- > 1', '(i += 2) < 7', '(i -= 2) >= 0', '(j = i + 1) < 6', '(j = i) > 2', '(i = j) < 5', 'i < (i = 4)', 'i > j',
  'a[i] > 2', 'a[i]', 'a[i + 1] === 3', 'a[i++] < 5', '1 <= a[i - 1]', 'p[i] > 0', 'p[i + 1] !== 7', 'z.charCodeAt(i) > 98', 'z.charCodeAt(i + 1)', 'z[i] === "c"',
  'in2', '!in2', 'd < 12', 'd - 1 > 4', 'i > 1 && a[i - 1] < 5', 'i < 0 || i > 6', '!(i > 1 && i < 6)', 'i > 1 && (i < 3 || i > 5)', '(i > 1, i < 6)', 'i > 2 ? i < 6 : i > 0',
]
const READ = (w) => `h = mix(h, a[i] ?? ${w}1); h = mix(h, a[i + 1] ?? ${w}2); h = mix(h, p[i] ?? ${w}3); h = mix(h, i * 700000001); h = mix(h, 1 / i < 0 ? ${w}4 : j)`
const PLACES = {
  'an if': (t) => `if (${t}) { ${READ(1)} } else { ${READ(2)} } ${READ(3)}`,
  'a return': (t) => `if (${t}) return mix(h, i * 3); ${READ(1)}`,
  'a choice': (t) => `h = mix(h, (${t}) ? a[i] ?? i * 700000001 : a[i - 1] ?? i * 900000001); ${READ(1)}`,
  'an and': (t) => `h = mix(h, +((${t}) && (a[i] ?? i * 700000001))); ${READ(1)}`,
  'an or': (t) => `h = mix(h, +((${t}) || (a[i] ?? i * 700000001))); ${READ(1)}`,
  'a while up': (t) => `let c = 0; while ((${t}) && c++ < 9) { ${READ(1)}; i++ } ${READ(2)}`,
  'a for down': (t) => `for (let c = 0; c < 9 && (${t}); i -= 1, c++) { ${READ(1)} } ${READ(2)}`,
  'a break': (t) => `for (let c = 0; c < 9; c++) { if (${t}) break; ${READ(1)}; i += 3 } ${READ(2)}`,
}
const ENTRY = { word: 'n | 0', number: '+n', given: 'n' }
const ARGS = [-2147483648, -3, -1, -0, 0, 1e-20, 0.5, 1, 2, 3, 4, 5, 6, 7, 8, 2147483647, 4294967298, NaN].map(n => [n])

const all = []
for (const [place, body] of Object.entries(PLACES)) for (const t of TESTS) for (const [kind, entry] of Object.entries(ENTRY)) {
  const names = `${/\bin2\b/.test(t) ? 'const in2 = i > 1 && i < 6; ' : ''}${/\bd\b/.test(t) ? 'const d = i * 3; ' : ''}`
  all.push({ name: `${t} in ${place}, a ${kind}`, args: ARGS, src: `const mix = (h, x) => x === x ? (h * 31 + x) % 1000003 : h * 31 % 1000003 + 5
export const f = (n) => { const a = new Int32Array([1, 2, 3, 4, 5, 6, 7]), p = [7, 6, 5, 4, 3, 2, 1, 0], z = 'abcdabcd'; let i = ${entry}, j = 2, h = 1; ${names}${body(t)}; return h }` })
}

test(sampled('a test leaves of its names what holds where it held and where it failed'), () => {
  population('tests', all, { configs: levels(0, 2, 'size', 'speed'), own: ['mix'], chunk: 48 })
})
