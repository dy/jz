// Programs of 32-bit words as hashes and ciphers write them, drawn at random: four variables, and at times one of
// the module's, each given words, elements an index may miss, sums nothing converts, comparisons, null, undefined
// and NaN, under conditions and loops, through a helper or in place; then read as words, as numbers and for what
// they are (`typeof`, `=== undefined`, joined), and at times a difference of two sums past a word's ends, in a
// closure's cell. What holds each (a word, a word and whether it is there, a number, a box) is the compiler's
// choice (src/compile/number-reads.js, src/optimize/missing-words.js, src/compile/plan/number-booleans.js), and
// the answer is Node's.
import test from 'tst'
import { population, sampled } from './_population.js'

let seed = 0
const rnd = () => {
  seed = seed + 0x6d2b79f5 | 0
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
  return ((t ^ t >>> 14) >>> 0) / 4294967296
}
const odds = (p) => rnd() < p, pick = (list) => list[Math.floor(rnd() * list.length)], some = (f, least = 1) => Array.from({ length: least + Math.floor(rnd() * 4) }, f)

function program() {
  const names = odds(0.5) ? ['a', 'b', 'c', 'd', 'held'] : ['a', 'b', 'c', 'd'], helper = odds(0.5)
  let loops = 0
  const at = () => pick(['i', 'j', 'i + 1', 'j & 15', 'i + j', 'i & 7', 'k', 'a & 15', 'b >> 2'])
  const element = () => `o[${at()}]`, literal = () => pick(['0', '1', '5', '31', '255', '-1', '2147483647', '65536', '0.5'])
  const leaf = () => odds(0.75) ? pick(names) : odds(0.5) ? literal() : element()
  const word = (d) => pick([
    () => `(${sum(d)} | 0)`, () => `(${sum(d)} | 0)`, () => `(${sum(d)} >>> 0)`, () => `(${sum(d)} ^ ${sum(d)})`, () => `(${sum(d)} & ${sum(d)})`,
    () => { const n = pick([1, 5, 13]); return `(${sum(d)} << ${n} | ${leaf()} >>> ${32 - n})` }, () => `Math.imul(${sum(d)}, ${sum(d)})`, () => `(${sum(d)} >> ${pick([0, 1, 7])})`,
    () => helper ? `mix(${sum(d)}, ${sum(d)})` : `(${sum(d)} | 0)`])()
  const sum = (d) => d <= 0 ? leaf() : pick([leaf, () => `(${sum(d - 1)} + ${sum(d - 1)})`, () => `(${sum(d - 1)} - ${sum(d - 1)})`, () => word(d - 1), () => word(d - 1), () => `((${leaf()} | 0) * ${pick([2, 3, 5, 0.5])})`])()
  const test = () => `${sum(1)} ${pick(['<', '>', '<=', '>=', '==', '!=', '===', '!=='])} ${sum(1)}`
  // (a sum of the variables a loop leaves unconverted passes 2^63, which ToInt32 saturates past: README, its divergences)
  const number = () => loops ? `(${element()} ${pick(['+', '-'])} ${pick([element, literal])()})` : sum(2)
  const value = () => pick([
    () => word(2), () => word(2), () => word(2), () => word(1), element, element, leaf, number, () => odds(0.3) ? test() : word(2),
    () => odds(0.2) ? pick(['null', 'undefined', 'NaN', '-0', '1.5']) : word(1), () => `(${test()} ? ${word(1)} : ${leaf()})`])()
  const assign = () => `${pick(names)} = ${value()};`
  const statement = (d) => pick([
    assign, assign, assign, () => `${pick(names)} ${pick(['^=', '+=', '|=', '&=', '-=', '<<=', '>>>='])} ${word(1)};`, () => `${pick(names)} = ${pick(names)} = ${value()};`,
    () => `m[${at()} & 15] = ${sum(2)};`,
    () => d > 0 ? `if (${test()}) { ${list(d - 1)} }${odds(0.4) ? ` else { ${list(d - 1)} }` : ''}` : assign(),
    () => { if (d < 2) return assign(); loops++; const s = `for (let k = ${pick(['0', '1', 'i & 3'])}; k < ${pick([3, 6, 18])}; k++) { ${list(d - 1)} }`; loops--; return s }])()
  const list = (d) => some(() => statement(d)).join(' ')
  const own = names.length > 4, first = `let k = 0, a = ${pick(['0', '1', 'o[i]', 'null'])}, b = ${pick(['o[i]', 'o[i]', 'i', '2'])}, c = ${pick(['o[j]', 'o[j]', 'j'])}, d${odds(0.7) ? ' = 0' : ''};`
  const body = `${odds(0.7) ? 'i = i | 0; j = j | 0;' : ''} m.fill(0); ${own ? 'held = 0;' : ''} ${first} ${list(3)} ${list(3)}`
  const last = pick(['(a | 0) + ":" + (b | 0) + ":" + (c | 0) + ":" + (d | 0)', '[a, b, c, d].join()', '(a | 0) + ":" + b', '[a | 0, b ^ c, typeof d].join()', '(a ^ b ^ c ^ d) >>> 0', 'String(a) + (b | 0) + (c === undefined) + (d == null)'])
  // (a number a multiple of 2^32 off the word that holds what it is made of, in a closure's cell or a local)
  const off = pick(['4294967290', '4294967296', '-4294967290', '2147483648']), read = () => pick(['near / 2', 'near ? 1 : 2', 'near & 5', 'near > 2', 'near + 1'])
  const kept = odds(0.4) ? `const far = (${pick(names)} & 3) + ${off}; let near = far - ${off}; const at = [() => ${read()}, () => ${read()}]; ${odds(0.3) ? `near = far - ${off} + 1;` : ''}` : ''
  return `const o = new ${pick(['Int32Array', 'Int32Array', 'Uint8Array', 'Uint32Array', 'Int16Array'])}(16), m = new Int32Array(16); for (let q = 0; q < 16; q++) o[q] = Math.imul(q + 3, 0x9e3779b1);${own ? ' let held = 0;' : ''}
${helper ? `const mix = (x, y) => { let s = x ^ y; for (let z = 0; z < 3; z++) { s = Math.imul(s, 31) + x | 0; s ^= y >>> z; s = s << 7 | s >>> 25 } return ${pick(['s', 's | 0', 's >>> 0', 's * 0.5', 'x'])} };\n` : ''}export const f = (i, j) => { ${body} let t = 0; for (let q = 0; q < 16; q++) t = t * 31 + m[q] | 0; ${kept} return t + "/" + ${last}${kept ? ` + "/" + at[i & 1]() + (${read()})` : ''}${own ? ' + "/" + (held | 0)' : ''} }`
}

const all = Array.from({ length: 480 }, (_, n) => { seed = Math.imul(n + 1, 0x9e3779b1); return { name: `program ${n}`, src: program(), args: [[0, 0], [3, 7], [15, 16], [40, 2], [-1, 5], [2, -9], [100, 100]] } })
const CHUNK = { own: ['o', 'm', 'held', 'mix'], chunk: 20 }
test(sampled('words, missing words and what is kept beside them: as Node'), () => {
  population('words', all.filter((_, i) => i % 3 !== 2), { configs: ['speed'], ...CHUNK })
  population('words, level 2', all.filter((_, i) => i % 3 !== 0), { configs: [2], ...CHUNK })
  population('words, level 0 and the size tier', all.filter((_, i) => i % 3 === 0), { configs: [0, 'size'], ...CHUNK })
})
