// A population of programs whose arrays keep their whole Numbers as words (src/compile/word-elements.js), each
// answering what Node answers. Two or three arrays, at the module's top or made in the function, whose elements index
// one another; what is stored is every kind of a Number a cell tells apart: a word at each end of its range, one past
// it, a fraction, -0, a NaN, the least subnormals, whose bits are a word's, beside undefined, null and a hole. Reads and
// stores stand under every kind of key, inside a loop a copy is made of and out of it, and the arrays grow, are filled,
// cut short, copied whole and handed on. Beside them an array of raw Numbers (src/compile/numeric-arrays.js) under the same keys.
import test from 'tst'
import { population, sampled } from './_population.js'
import { mkRng } from './_fuzz.js'

const CONFIGS = [2, true, 3, 'size', 'speed']

const HEAD = `const F = new Float64Array(1), U = new Uint32Array(F.buffer)
let h = 0
const see = (x) => { if (x === undefined) h = (h * 31 + 1) % 1000003; else if (x === null) h = (h * 31 + 2) % 1000003; else if (x !== x) h = (h * 31 + 3) % 1000003; else { F[0] = x; h = (h * 31 + U[0] % 9973 + U[1] % 9967) % 1000003 } }
const at = (a, i) => a[i]
const put = (a, i, x) => { a[i] = x }
const walk = (a, i, n) => n === 0 ? i : walk(a, a[i], n - 1)
const T = new Int32Array([5, 3, 1, 7, 0, 2, 6, 4]), S = 'abcdefgh', K = [4, 0, 6, 2, 7, 1, 3, 5]
const boxed = () => { U[1] = 0x7FF80002; U[0] = 0; return F[0] }`

// (the bits 1, 2^31 - 1 and 2^31 of a double: the first two are a word's)
const LEAST = ['5e-324', '1.060997895e-314', '1.0609978955e-314', '-5e-324']
const WORDS = ['0', '1', '2', '3', '5', '7', '8', '-1', '2147483647', '-2147483648', '-2147483647']
const OTHERS = ['-0', '0.5', '-2.5', '2147483648', '-2147483649', '4294967296', 'NaN', 'Infinity', '-Infinity', '1e300', ...LEAST]

const program = (seed) => {
  const g = mkRng(seed), names = g.pick([['p', 'q'], ['p', 'q'], ['p', 'q', 'r']]), array = () => g.pick(names)
  const missing = g.chance(0.5), odd = g.chance(0.75)
  const key = () => g.pick(['i', 'i', 'j', 'j', 'k', 'i + 1', 'n - i', `${array()}[i]`, `${array()}[j]`, 'x', '(i * 3) % 8', '0', '7'])
  const value = () => g.pick([
    () => g.pick(WORDS), () => g.pick(WORDS), () => g.pick(['i', 'j', 'k', 't', 'x', 'i - j', 'i * 0.5', '-i']),
    () => `${array()}[${key()}]`, () => `${array()}[${key()}]`, () => `T[i % 8]`, () => `K[i % 8]`,
    () => odd ? g.pick(OTHERS) : g.pick(WORDS), () => odd ? 'x * 0.5' : 'x',
    () => missing ? g.pick(['undefined', 'null']) : '6',
    () => `(${g.pick(['i < j', 'x > 2', `${array()}[i] > 3`])} ? ${array()}[${key()}] : ${odd ? g.pick(OTHERS) : g.pick(WORDS)})`,
  ])()
  // (a store far past the end makes an array no engine lays out: a key is a name, or one the text bounds)
  const place = () => g.pick(['i', 'i', 'j', 'j', '7', 'i + 1', '(i * 3) % 8', '-1', 'i - 3', 'i * 0.5'])
  const far = () => g.pick([place, key])()
  const store = (a, x, v) => /^[-ij07(]/.test(x) && !/k|x/.test(x) ? `${a}[${x}] = ${v}` : `if (!(${x} > 40)) ${a}[${x}] = ${v}`
  const statement = (deep = 0) => g.pick([
    () => store(array(), far(), value()),
    () => store(array(), far(), value()),
    () => { const a = array(), x = key(), y = place(); return `{ const u = ${a}[${x}]; ${store(a, x, `${a}[${y}]`)}; ${a}[${y}] = u }` },
    () => { const a = array(); return `for (let i = 0, j = ${g.pick(['k % 16', '7', 'n'])}; i < j; i++, j--) { const u = ${a}[i]; ${a}[i] = ${a}[j]; ${a}[j] = u }` },
    () => { const a = array(), b = array(); return `for (let i = 0; i < ${g.pick(['n', '8', `${b}.length`])}; i++) ${a}[i] = ${g.pick([`${b}[i]`, `${b}[i + 1]`, `${b}[i] + 1`, `${b}[${a}[i]]`, 'i'])}` },
    () => `t = ${array()}[${key()}]; see(t)`,
    () => `see(${array()}[${key()}])`,
    () => `see(T[${array()}[${key()}]]); see(K[${array()}[${key()}]])`,
    // (Numbers that index nothing, one a NaN of undefined's bits: raw under the same keys)
    () => `see(w[${array()}[${key()}]])`,
    () => { const x = `${array()}[${key()}]`; return `if (!(${x} > 40)) w[${x}] = ${g.pick(['x * 0.25', 'boxed()', 'w[i] + 0.5', '-0'])}` },
    () => `see(S.charCodeAt(${array()}[${key()}]))`,
    () => `{ const a = ${array()}; if (a.length < 40) ${g.pick([`a.push(${value()})`, `a.push(${value()}, ${value()})`, `a[a.length] = ${value()}`, ...missing ? [`a[a.length + 2] = ${value()}`] : []])} }`,
    () => `{ const a = ${array()}; a[${g.pick(['0', 'i', 'j'])}]${g.pick([' += 1', '++', ' -= 2', '--', ' *= 0.5', ' = a[1] - 1'])}; }`,
    () => `see(${array()}.length)`,
    () => `${array()}.fill(${value()}${g.pick(['', '', ', 2', ', 1, 5'])})`,
    () => missing ? `if (${array()}[${key()}] ${g.pick(['=== undefined', '== null', '!== null', '!== undefined'])}) see(${array()}[${key()}])` : `see(${array()}[${key()}] + 1)`,
    () => `if (${array()}[${key()}] ${g.pick(['<', '>=', '===', '!=='])} ${array()}[${key()}]) see(7)`,
    () => `if (${array()}[${key()}]) see(9)`,
    () => `see(${array()}[${key()}] ${g.pick(['||', '??'])} 11)`,
    () => `see(at(${array()}, ${key()}))`,
    () => { const x = key(); return `if (!(${x} > 40)) put(${array()}, ${x}, ${value()})` },
    () => { const a = array(); return `see(walk(${a}, i % 8, 5))` },
    () => { const a = array(); return `{ let u = i % 8, c = 0; while (u >= 0 && u < ${a}.length && c < 20) { u = ${a}[u]; c++ } see(u); see(c) }` },
    () => deep > 1 ? 'see(i)' : `if (${g.pick(['i < j', 'x < 3', `${array()}[i] === ${array()}[j]`])}) { ${statement(deep + 1)} } else { ${statement(deep + 1)} }`,
    () => deep > 1 ? 'see(j)' : `for (let m = 0; m < 3; m++) { ${statement(deep + 1)}; ${statement(deep + 1)} }`,
    () => missing ? `if (${array()}.length > 4) ${array()}.length = ${g.pick(['4', '6', '12'])}` : 'see(k)',
    () => { const a = array(); return `{ const F2 = () => { ${a}[${g.pick(['1', 'i'])}] = ${value()}; return ${a}[2] }; see(F2()) }` },
  ])()
  // (one program in four copies an array whole: a spread takes the elements as they lie)
  const own = mkRng(seed * 7919), some = () => own.pick(names)
  const copy = own.chance(0.25) ? own.pick([
    () => { const a = some(); return `{ const c = [...${a}, ${own.pick(['i', '1', 'x'])}]; see(c[c[${own.pick(['0', 'i', 'j'])}]]); c[1] = ${a}[i]; see(c[2]) }` },
    () => { const a = some(); return `if (${a}.length < 40) ${a}.push(${own.pick(['...K', '1, ...K', `...${some()}`, '...T, 2'])})` },
    () => `{ const c = [${own.pick(['...K', '1, ...K, 0', '...T'])}]; c[i] = j; see(c[c[c[0]]]) }`,
  ])() + '\n    ' : ''
  const literal = () => Array.from({ length: 8 }, () => g.pick([...WORDS, ...WORDS, ...odd ? OTHERS : [], ...missing ? ['undefined', 'null'] : []])).join(', ')
  const made = (name) => g.pick([
    () => `const ${name} = [${literal()}]`,
    () => `const ${name} = []; for (let i = 0; i < 8; i++) ${name}.push((i * 5 + 3) % 8)`,
    () => `const ${name} = [${g.pick(['x, x + 1, n, 3, 1, 0, 2, 5', '1, 0, 3, 2, 5, 4, 7, 6'])}]`,
    () => missing ? `const ${name} = new Array(8); for (let i = 0; i < ${g.pick(['8', '5'])}; i++) ${name}[i] = 7 - i` : `const ${name} = [7, 6, 5, 4, 3, 2, 1, 0]`,
  ])()
  const top = g.chance(0.4), body = Array.from({ length: g.pick([2, 3, 4, 6]) }, () => statement()).join('\n    ')
  const literals = names.map((n) => `const ${n} = [${literal()}]`), again = names.map((n) => `${n}.length = 0; for (let i = 0; i < 8; i++) ${n}.push((i * 3 + ${g.pick(['x', '1', 'n'])}) % 8)`)
  return {
    name: `word elements ${seed}`, args: ARGS,
    src: `${HEAD}\n${top ? literals.join('\n') + '\n' : ''}export let f = (m, y) => {
  h = 7; let t = 0; const n = m | 0, x = +y
  const w = [0.5, x, -2.5, 1.5]; w.push(boxed())
  ${top ? again.join('; ') : names.map(made).join('; ')}
  for (let i = 0, j = 7, k = ${g.pick(['0', `${names[0]}[0]`])}; i < n; i++, j--) {
    ${copy}${body}
    k = ${names[0]}[${g.pick(['0', 'i', 'k'])}]
  }
  ${names.map((a) => `see(${a}.length); for (let i = 0; i < ${a}.length; i++) see(${a}[i])`).join('; ')}; see(p[${names[1]}[1]]); for (let i = 0; i < w.length; i++) see(w[i])
  return h
}`,
  }
}
const ARGS = [[0, 0], [1, 1], [3, 2], [8, 3], [5, 0.5], [6, -1], [7, NaN], [4, 2147483647], [8, 2147483648], [9, -0], [8, 5]]
const P = Array.from({ length: 40 }, (_, i) => program(i + 1))

test(sampled('word elements population: 40 programs of arrays that index one another, 5 configurations'), () =>
  population('word elements', P, { configs: CONFIGS, own: ['F', 'U', 'boxed', 'h', 'see', 'at', 'put', 'walk', 'T', 'S', 'K', 'p', 'q', 'r'], chunk: 1 }))
