// Functions that call themselves, each answering what Node answers: the splice of a small one into its
// own calls (optimize/recurse.js) keeps each level's names, order and way out apart.
//
// A program is one recursive function of five parameters (a depth, two words, a float, a node or null)
// with one to three calls of itself, each in one of the places a call may stand: joined to an answer on
// either side, held in a local, a statement, a condition, an arm of a choice, an operand of && or ||, a
// loop's body, a loop's test, a switch's arm, a `try`, an argument of another call of it; through a
// helper that calls it back, or a closure. Between them the function writes the module's variables and
// a typed array, which the calls read, allocates, returns early, returns out of a loop and throws. Its
// answer is a word, a number, a BigInt or nothing. `f` answers what the call gave (a throw caught
// outside gives what was thrown), `g` the state it left, so an order changed anywhere shows in either.
//
// The floats are sums of small multiples of a power of two, exact in any order ('speed' may add in
// another); a second population adds tenths and thirds and leaves 'speed' out: at every other level
// a float answer is JavaScript's to the bit.
import test from 'tst'
import { ok } from 'tst/assert.js'
import { population, sampled } from './_population.js'
import { wat } from './util.js'
import { onKernel } from './_matrix.js'

const generate = (seed, count, { rough = false, small = false } = {}) => {
  let state = seed >>> 0 || 1
  const rnd = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296 }
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1))
  const program = (k) => {
    const kind = pick(['word', 'word', 'num', 'num', 'num', 'void', 'big'])
    const used = { helper: false }
    let calls = pick(small ? [1, 1, 2] : [1, 1, 1, 2, 2, 3]), names = 0
    const cond = () => pick(['a > c', '(a & 1) === 0', 'n === 2', 'log % 3 === 1', 't === null', 'b > 1', '(n + c) % 3 === 0', 'word[n & 7] > a'])
    const w = () => pick(['a', 'c', 'n', `${int(1, 9)}`, 'a + c', 'a - n', 'a ^ c', '(log & 15)', 'word[a & 7]', '(t === null ? 5 : t.v)'])
    const num = () => pick(['b', 'b * 0.5', 'b + n', '-b', '0.25', '-0', ...(rough ? ['b * 0.1', 'b / 3', '0.1', '(a + 0.7) * b'] : []), w()])
    const val = () => kind === 'num' ? num() : kind === 'big' ? pick(['1n', 'BigInt(n)', 'BigInt(a & 7)', '-2n']) : `(${w()} | 0)`
    const word = () => pick(['a', 'c', `a + ${int(1, 3)}`, '(a ^ log) & 1023', 'log & 255', 'c - 1', '(a + c) & 511', 'word[c & 7] & 255', 'n'])
    const float = () => pick(['b', 'b * 0.5', 'b - 1', 'c * 0.5', '1.5', ...(rough ? ['b * 0.3', 'b + 0.1'] : [])])
    const node = () => pick(['t', 't === null ? null : t.l', 't === null ? tree : t.r', 'null'])
    const args = (a = word()) => `n - ${pick([1, 1, 1, 2])}, ${a}, ${pick(['c', 'a', word()])}, ${float()}, ${node()}`
    const self = () => { const r = rnd(); if (r < 0.04) { used.helper = true; return `help(${args()})` } return `rec(${args()})` }
    // its answer as a word, for a condition or a word's sum
    const asWord = (c) => kind === 'void' ? `(${c}, log & 7)` : kind === 'big' ? `Number(BigInt.asIntN(16, ${c}))` : kind === 'num' ? `(${c} | 0)` : c
    const zero = kind === 'big' ? '0n' : '0'
    const note = () => pick([`log = (log * 31 + ${w()}) | 0`, `log = (log ^ ${w()}) | 0`, `word[${pick(['n & 7', 'a & 7', '3'])}] = ${w()}`, `word[1] += ${int(1, 5)}`, `held = [${w()}, ${w()}]`, `log = (log + held.length + held[0]) | 0`, `held.push(${w()})`, `log = (log + ('' + a).length) | 0`, `{ let q; if (${cond()}) q = ${w()}; log = (log * 3 + (q === undefined ? 1 : q)) | 0 }`])
    const body = []
    const x = `x${names++}`
    body.push(`let ${x} = ${kind === 'void' || rnd() < 0.4 ? zero : val()}`)
    const put = (e) => kind === 'void' ? `log = (log * 7 + ${asWord(e)}) | 0` : kind === 'word' ? pick([`${x} = (${x} * 3 + ${e}) | 0`, `${x} = ${x} ^ ${e}`, `${x} += ${e}`, `${x} = ${e}`]) : pick([`${x} += ${e}`, `${x} -= ${e}`, `${x} = ${e}`, `${x} = ${e} + ${x}`])
    const place = () => {
      const c = self(), i = `i${names++}`
      return pick([
        () => put(c), () => put(c), () => c,
        () => kind === 'void' ? c : `const y${i} = ${c}; ${note()}; ${x} ${pick(['+=', '-='])} y${i}`,
        () => `if (${asWord(c)} > ${int(0, 9)}) { ${note()} } else { ${note()} }`,
        () => kind === 'void' ? `if (${cond()}) ${c}` : `${x} = ${cond()} ? ${c} : ${x}`,
        () => `if (${cond()} ${pick(['&&', '||'])} ${asWord(c)} > 2) ${note()}`,
        () => `for (let ${i} = 0; ${i} < ${pick(['2', '(n & 3)', '(a & 1) + 1'])}; ${i}++) { ${note()}; ${put(c)} }`,
        () => `for (let ${i} = 0; ${i} < 2; ${i}++) { if (${cond()}) ${pick(['continue', 'break', kind === 'void' ? 'return' : `return ${x}`])}; ${put(c)}; ${note()} }`,
        () => `let ${i} = 0; while (${i} < 2 && ${asWord(c)} > ${i}) ${i}++; log = (log + ${i}) | 0`,
        () => `try { ${put(c)}; ${note()} } catch (e) { ${note()} }`,
        () => `switch (a & 3) { case 0: ${put(c)}; break; case 1: ${note()}; case 2: ${note()}; break; default: ${kind === 'void' ? `${c}; return` : `return ${c}`} }`,
        () => { calls--; return put(`rec(${args(`${asWord(c)} & 63`)})`) },
        () => rnd() < 0.3 ? `[1, 2].forEach(k => { ${put(c)} })` : put(c),
      ])()
    }
    const last = rnd() < 0.6 ? 1 : 0
    while (calls > last) {
      calls--
      if (rnd() < (small ? 0.2 : 0.5)) body.push(note())
      body.push(place())
      if (rnd() < (small ? 0.1 : 0.2)) body.push(`if (${cond()}) ${rnd() < 0.3 ? 'throw a & 63' : kind === 'void' ? 'return' : `return ${val()}`}`)
    }
    if (rnd() < (small ? 0.3 : 0.7)) body.push(note())
    const joined = kind === 'void' ? [] : kind === 'word' ? ['+', '^', '|', '&'] : ['+', '+', '-']
    const end = () => {
      const c = self()
      if (kind === 'void') return pick([c, `if (${cond()}) ${c}`, `if (${cond()}) { ${c} } else ${c}`, `return ${c}`])
      const e = () => pick([x, val()]), op = pick(joined), wrap = (s) => kind === 'word' ? `(${s}) | 0` : s
      return 'return ' + pick([
        () => c, () => wrap(`${e()} ${op} ${c}`), () => wrap(`${e()} ${op} ${c}`), () => wrap(`${c} ${op} ${e()}`), () => wrap(`${e()} ${op} ${c} ${op} ${e()}`),
        () => wrap(`${c} ${op} ${self()}`), () => wrap(`${e()} ${op} ${self()} ${op} ${c}`),
        () => `${cond()} ? ${c} : ${wrap(`${e()} ${op} ${self()}`)}`, () => `${cond()} ? ${wrap(`${e()} ${op} ${c}`)} : ${e()}`,
        () => kind === 'word' ? `Math.imul(${e()}, ${c})` : kind === 'big' ? `BigInt.asIntN(64, ${e()} * ${c})` : wrap(`${e()} ${op} (${e()} ${op} ${c})`),
      ])()
    }
    body.push(last ? end() : kind === 'void' ? note() : `return ${kind === 'word' ? `${x} | 0` : x}`)
    const base = kind === 'void' ? 'return' : kind === 'word' ? `return ${pick(['a | 0', '1', '(a ^ c) | 0'])}` : kind === 'big' ? 'return BigInt(a & 15)' : `return ${pick(['b', '-0', 'a', 'b * 0.5', '1'])}`
    const src = `let log = 0, fuel = 0, held = [1]
const word = new Int32Array(8)
class Node { constructor(v, l, r) { this.v = v; this.l = l; this.r = r } }
const tree = new Node(3, new Node(1, null, new Node(4, null, null)), new Node(2, null, null))
const rec = (n, a, c, b, t) => {
  if (n <= 0 || ++fuel > 400) ${base}
  ${body.join(';\n  ')}
}${used.helper ? '\nconst help = (n, a, c, b, t) => rec(n - 1, a, c, b, t)' : ''}
export let f = (n, a) => { log = 0; fuel = 0; held = [1]; for (let i = 0; i < 8; i++) word[i] = i; try { ${kind === 'void' ? 'rec(n | 0, a | 0, 2, 1.5, tree); return log' : 'return rec(n | 0, a | 0, 2, 1.5, tree)'} } catch (e) { return typeof e === 'number' ? ${kind === 'big' ? 'BigInt(e) + 1000n' : 'e + 1000'} : ${kind === 'big' ? '-1n' : '-1'} } }
export let g = () => { let s = log; for (let i = 0; i < 8; i++) s = (s * 31 + word[i]) | 0; return s + fuel * 0.5 }`
    return { name: `${kind} ${seed}.${k}`, src, args: [[0, 3], [1, 2], [3, 5], [4, 0], [6, 1], [7, 6]] }
  }
  return Array.from({ length: count }, (_, k) => program(k))
}
const OWN = ['rec', 'help', 'log', 'fuel', 'held', 'word', 'Node', 'tree']
const EXACT = [0, 2, 'speed', true], ROUGH = [0, 2, true]

for (const [label, seed, small] of [['small functions', 11, true], ['small functions', 12, true], ['larger ones', 13, false]]) test(sampled(`a function that calls itself answers as Node does: ${label}, seed ${seed}`), () => {
  population(`recursion, ${label} ${seed}`, generate(seed, 120, { small }), { configs: EXACT, own: OWN, chunk: 12 })
})
test(sampled('its float answer is JavaScript\'s to the bit where a sum may not be reordered'), () => {
  population('recursion, rough floats', generate(21, 120, { rough: true, small: true }), { configs: ROUGH, own: OWN, chunk: 12 })
})
// A function that only adds its calls up, by where its sum starts, what it returns at the end of a branch, what else it
// adds and where it leaves; `k` is handed on as it came, changed on the way down or written.
const summing = () => {
  const rows = [], add = { number: (t) => `s += ${t}`, turned: (t) => `s = ${t} + s`, word: (t) => `s = (s + ${t}) | 0` }
  for (const start of ['0', '2', '-3', '0.5', '-0']) for (const base of ['1', '0', '-0', '-2', '17', '0.1', 'k', '9007199254740991'])
    for (const [more, rest] of [['none', ''], ['a constant', 'PUT(2)'], ['the parameter', 'PUT(k)'], ['a way out', 'if (i === n) return s'], ['an answer', 'if (i > 2) return 4']])
      for (const how of Object.keys(add)) for (const [hand, arg, write] of [['handed on', 'k', ''], ['changed', 'k + 1', ''], ['written', 'k', 'k = k ^ 1']]) {
        if ((rows.length * 7 + base.length + more.length) % 4 && how === 'word') { rows.push(null); continue }
        const put = (t) => add[how](t)
        rows.push({ name: `sum from ${start}, ${base} at the end, ${more}, ${how}, ${hand}`, args: [[0, 3], [1, 2], [3, 5], [5, 1]],
          src: `const rec = (n, k) => {
  if (n <= 0) return ${base}
  let s = ${start}
  ${write}
  for (let i = 0; i < 3; i++) { ${rest.replace(/PUT\((.*?)\)/, (_, t) => put(t))}; ${put(`rec(n - 1 - i, ${arg})`)} }
  return s
}
export let f = (n, k) => rec(n | 0, k | 0)` })
      }
  return rows.filter(Boolean)
}
test(sampled('a function that sums its calls answers as JavaScript does'), () => {
  population('recursion, a sum of its calls', summing(), { configs: [0, 2, 'speed'], own: ['rec'], chunk: 40 })
})
test('the population holds functions the splice takes and functions it leaves', () => {
  if (onKernel()) return
  const progs = generate(11, 60, { small: true })
  let taken = 0
  for (const p of progs) {
    const at = (recursionUnroll) => wat(p.src, { optimize: { level: 'speed', watr: false, recursionUnroll } })
    if (at(true) !== at(false)) taken++
  }
  ok(taken >= 12 && taken <= 50, `spliced: ${taken} of ${progs.length}`)
})
