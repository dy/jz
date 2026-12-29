// A population of loops that divide by a constant, each answering what Node answers: quotients, remainders and
// averages of every integer element, over divisors on both sides of each lane's width and of the powers of two,
// into words and into bytes. Lanes divide by the inverse (src/optimize/vectorize/superword.js `inverse`: Granlund and
// Montgomery, "Division by invariant integers using multiplication", PLDI 1994), whose worst words are those a
// multiple of the divisor and one below it: the elements hold them beside the ends of every width.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const CONFIGS = [0, 2, 3, 'size', 'speed']
const DIVISORS = [2, 3, 5, 7, 8, 9, 10, 11, 13, 25, 60, 64, 100, 127, 255, 256, 641, 1000, 1024, 10000, 65535, 65536, 65537, 1000003, 0x7fffffff]
const LOOPS = [
  ['a quotient', (d) => `(a[i] / ${d}) | 0`], ['a remainder', (d) => `a[i] % ${d}`], ['a small quotient', (d) => `((a[i] & 0xfff) + 5) / ${d} | 0`],
  ['an average', (d) => `((a[i] & 0xff) + (a[i + 1] & 0xff) + (a[i + 2] & 0xff)) / ${d} | 0`], ['a digit', (d) => `48 + (a[i] & 0xffff) % ${d}`],
]
const program = (T, O, d, [name, e]) => ({ name: `${name} of ${T} by ${d} into ${O}`, sides: [T, O, d, name], args: [[0], [5], [253]],
  src: `const a = new ${T}(256), o = new ${O}(256)
const E = [0, 1, -1, 2147483647, -2147483648, 2147483646, -2147483647, 65535, 65536, 32767, -32768, 255, 256, 254, 127, -128]
export let f = (n) => { let x = 123456789
  for (let i = 0; i < 256; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; o[i] = 0; a[i] = i < 16 ? E[i] : i & 1 ? x >> (x & 31) : (x % 33) * ${d} - (x >>> 9 & 1) }
  for (let i = 0; i < n; i++) o[i] = ${e(d)}
  let h = 0; for (let i = 0; i < 256; i++) h = Math.imul(h, 31) + o[i] | 0
  return h }` })
const SOURCES = ['Int32Array', 'Uint32Array', 'Int16Array', 'Uint16Array', 'Int8Array', 'Uint8Array']
const P = everyPair(SOURCES.flatMap(T => ['Int32Array', 'Uint8Array'].flatMap(O => DIVISORS.flatMap(d => LOOPS.map(l => program(T, O, d, l))))))
test(sampled(`lane division population: ${P.length} loops, 5 configurations`), () => population('lane division', P, { configs: CONFIGS, own: ['a', 'o', 'E'], chunk: 25 }))
