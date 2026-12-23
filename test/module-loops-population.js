// A loop among a module's own statements is a function the module calls there (src/prepare/module-loops.js):
// each form of a loop over each kind of state, its last value read each way, against Node.
import test from 'tst'
import { population, sampled } from './_population.js'

// Each form of the loop: `B` its body, which reads `i`; what a name of the loop holds after it, where the module sees one.
const LOOPS = {
  'a counted loop': [(B) => `for (let i = 0; i < 6; i++) { ${B} }`],
  'a var counter': [(B) => `for (var i = 0; i < 6; i++) { ${B} }`, 'i'],
  'counting down': [(B) => `for (let i = 5; i >= 0; i -= 2) ${B.includes(';') ? `{ ${B} }` : B}`],
  'a while over a name': [(B) => `let i = 0; while (i < 6) { ${B}; i++ }`, 'i'],
  'a do over a name': [(B) => `let i = 6; do { ${B}; i += 3 } while (i < 6)`, 'i'],
  'for…of': [(B) => `for (const i of [3, 1, 2]) { ${B} }`],
  'for…of a name declared ahead': [(B) => `let i; for (i of [3, 1, 2]) { ${B} }`, 'i'],
  'for…in': [(B) => `for (const k in { a: 1, bc: 2 }) { const i = k.length; ${B} }`],
  'one in another': [(B) => `for (let j = 0; j < 3; j++) for (let i = j; i < 3; i++) { ${B} }`],
  'a label left': [(B) => `out: for (let i = 0; i < 6; i++) { for (let j = 0; j < 3; j++) { if (j === 2) continue out; if (i === 4) break out; ${B} } }`],
  'no round': [(B) => `for (let i = 5; i < 3; i++) { ${B} }`],
  'under a test': [(B) => `if (start(1) > 0) { for (let i = 0; i < 4; i++) { ${B} } }`],
  'in a try': [(B) => `try { for (let i = 0; ; i++) { if (i > 3) throw new Error('end'); ${B} } } catch (e) { note(e.message) }`],
}
// Each state: how it is declared, what a round does to it, how it is read.
const STATES = {
  'a number': ['let s = 0', 's = (s * 3 + i) % 1000', 's'],
  'a word': ['let s = 1', 's = (s << 1 ^ i) & 0xFFFF; s = s >>> 1 ^ -(s & 1) & 0xA001', 's'],
  'a fraction': ['let s = 0.5', 's = s / 2 + i', 's'],
  'a string': ["let s = ''", "s += i + ','", 's'],
  'null until a round': ['let s = null', 's = s === null ? i : s + i', 'String(s)'],
  'nothing until a round': ['let s', 's = s === undefined ? 1 : s + 1', 'String(s)'],
  'a boolean': ['let s = false', 's = !s', 'String(s)'],
  'a BigInt': ['let s = 1n', 's = s * 2n + BigInt(i)', 'String(s)'],
  'an array': ['const s = []', 's.push(i * 2)', "s.join('-')"],
  'a typed array': ['const s = new Uint8Array(8)', 's[i & 7] += i * 40 + 1', 's.join()'],
  'an object': ['const s = { n: 0, last: null }', 's.n += i; s.last = i', "s.n + '/' + s.last"],
  'a map': ['const s = new Map()', 's.set(i % 3, i * i)', "[...s.values()].join()"],
  'closures of the round': ['const s = []', 'const v = i * 10; s.push(() => v + i)', 's.map((g) => g()).join()'],
  'closures that count': ['const s = []', 'let v = i; s.push(() => v++)', "s.map((g) => g() + g()).join() + s.length"],
  'two that swap': ['let s = 1, q = 2', '[s, q] = [q, (s + q + i) % 97]', "s + '/' + q"],
  'a value a call gives': ['let s = start(3)', 's += start(i)', 's'],
  'a name a function writes': ['let s = 0; const add = (v) => { s += v; return s }', 'if (add(i) > 6) s -= 5', 's'],
  'a function of the round': ['let s = 0', 'const twice = (v) => v * 2 + s; s = twice(i) % 100', 's'],
  'a name the body hides': ['let s = 0; const q = 7', '{ const q = i; s += q } s += q', "s + '/' + q"],
  'a value of the class': ['let s = null; class P { constructor(v) { this.v = v } up() { return this.v + 1 } }', 's = new P(s === null ? i : s.up())', 's === null ? -1 : s.v'],
}
// Who reads the state after the loop: a function, the module's own next statement, or a second loop and then that.
const READS = {
  'by a function': (loop, D, R, after) => `${D}\n${loop(0)}\nexport const f = (x) => ${R} + ' ' + ${after} + ' ' + notes.join()`,
  'by the module': (loop, D, R, after) => `${D}\n${loop(0)}\nconst result = ${R} + ' ' + ${after}\nexport const f = (x) => result + ' ' + notes.join()`,
  'by a loop after a kept name': (loop, D, R, after) => `${D}\n${loop(0)}\nconst kept = { at: ${R} }\n{ ${loop(1)} }\nlet result = ''; for (let k = 0; k < 2; k++) result += ${R}\nexport const f = (x) => kept.at + ' ' + result + ' ' + notes.join()`,
}
const HEAD = 'const notes = []; const note = (v) => { notes.push(v); return v }; const start = (v) => note(v) + 1'
const OWN = ['notes', 'note', 'start', 's', 'q', 'i', 'add', 'P', 'result', 'kept']

const all = []
for (const [form, [loop, left]] of Object.entries(LOOPS)) for (const [state, [D, B, R]] of Object.entries(STATES)) for (const [read, make] of Object.entries(READS))
  all.push({ name: `${form}, ${state}, read ${read}`, args: [[1]], src: `${HEAD}\n${make(() => loop(B), D, R, left ?? "''")}` })

const CHUNK = { own: OWN, chunk: 45 }
test(sampled('a loop among a module\'s own statements: as Node'), () => {
  population('module loops', all, { configs: [2], ...CHUNK })
  population('module loops, the speed tier', all.filter((_, i) => i % 2 === 1), { configs: ['speed'], ...CHUNK })
  population('module loops, level 0 and the size tier', all.filter((_, i) => i % 4 === 2), { configs: [0, 'size'], ...CHUNK })
})
