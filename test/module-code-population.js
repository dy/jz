// A module's own statements (src/prepare/module-code.js), against Node: a loop among them is a function the
// module calls there, each form of one over each kind of state, its last value read each way; what a block
// among them declares is a name of the module, each form of one hiding a name of the module's with each kind
// of value, read there and by closures, in the entry and in a module beside another of the same names.
import test from 'tst'
import { is } from 'tst/assert.js'
import { jz, oracle } from './util.js'
import { population, sample, sampled } from './_population.js'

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

// Each form of a block, `B` what stands in it.
const BLOCKS = {
  'a block': (B) => `{ ${B} }`,
  'a block in a block': (B) => `{ let j = 9; { ${B} } note(j) }`,
  'the second of two': (B) => `{ let j = 8; note(j) }\n{ ${B} }`,
  'an arm': (B) => `if (on) { ${B} }`,
  'the other arm': (B) => `if (!on) { note(0) } else { ${B} }`,
  'a try': (B) => `try { ${B} } catch (e) { note(e.message) }`,
  'a handler': (B) => `try { note(1); if (on) throw 3 } catch (e) { ${B}; note(e) }`,
  'a finally': (B) => `try { note(1) } finally { ${B} }`,
  'a case': (B) => `switch (on) { case 1: { ${B}; break } default: note(0) }`,
  'a case with no braces': (B) => `switch (on) { case 1: ${B}; break; default: note(0) }`,
  'a label': (B) => `out: { ${B}; if (on) break out; note(0) }`,
}
// What it declares as `j`, a write of it, a read.
const VALUES = {
  'a number': ['let j = 5', 'j++', 'j'],
  'a constant': ['const j = 5', '', 'j'],
  'nothing at first': ['let j; j = 5', 'j += 2', 'j'],
  'of a list': ['let [j, m] = [5, 6]', 'j += m', 'j'],
  'of an object': ['let { j, m } = { j: 5, m: 6 }', 'j += m', 'j'],
  'a string': ["let j = 'ab'", "j += 'c'", 'j'],
  'an arrow': ['const j = (v) => v * 2 + on', '', 'j(4)'],
  'a function': ['function j(v) { return v * 2 + on }', '', 'j(4)'],
  'a class': ['class j { v() { return 3 + on } }', '', 'new j().v()'],
  'an object': ['const j = { a: 4, b: 5 }', 'j.a++', "j.a + '/' + j.b"],
  'an array': ['const j = [4, 5]', 'j.push(j.length)', 'j.join()'],
  'a typed array': ['const j = new Uint8Array(3)', 'j[1] += 200', 'j.join()'],
}
const USES = {
  'read there': (D, W, R) => `${D}; ${W}; note(${R})`,
  'read by a closure': (D, W, R) => `${D}; ${W}; read = () => ${R}`,
  'written by a closure': (D, W, R) => `${D}; read = () => { ${W}; return ${R} }`,
  'read by a closure ahead of it': (D, W, R) => `const ahead = () => ${R}; ${D}; note(ahead())`,
}
// The module's own `j`, which a function writes and the module's next statement reads.
const HIDDEN = { 'a number': ['let j = 1; const bump = () => { j += 10 }', 'j'], 'a function': ['const j = () => 7; const bump = () => note(j())', 'j()'] }

const blocks = []
for (const [form, block] of Object.entries(BLOCKS)) for (const [value, [D, W, R]] of Object.entries(VALUES)) for (const [use, body] of Object.entries(USES)) for (const [over, [J, was]] of Object.entries(HIDDEN)) {
  if (over !== 'a number' && form !== 'a block' && form !== 'an arm' || !W && use === 'written by a closure') continue
  blocks.push({ name: `${form}, ${value} over ${over}, ${use}`, args: [[1]],
    src: `const notes = []; const note = (v) => { notes.push(v); return v }; let read = () => ''; const on = note(1)\n${J}\n${block(body(D, W, R))}\nbump()\nconst after = ${was}\nexport const f = (x) => read() + ' ' + read() + ' ' + after + ' ' + ${was} + ' ' + notes.join()` })
}
test(sampled('a block among a module\'s own statements: as Node'), () => {
  const own = ['notes', 'note', 'read', 'on', 'j', 'm', 'bump', 'after']
  population('module blocks', blocks, { configs: [2], own, chunk: 60 })
  population('module blocks, the speed tier', blocks.filter((_, i) => i % 4 === 1), { configs: ['speed'], own, chunk: 60 })
  population('module blocks, level 0 and the size tier', blocks.filter((_, i) => i % 4 === 3), { configs: [0, 'size'], own, chunk: 60 })
})
test(sampled('a block of an imported module, beside another module of its names: as Node'), () => {
  // (sixteen modules a program, each with every name of the others)
  const progs = sample(blocks.filter((_, i) => i % 3 === 0), 'imported blocks'), wrong = []
  for (let at = 0; at < progs.length; at += 16) {
    const part = progs.slice(at, at + 16), files = Object.fromEntries(part.map((p, i) => [`./m${i}.js`, p.src]))
    const entry = part.map((_, i) => `export { f as f${i} } from './m${i}.js'`).join('\n')
    for (const optimize of [2, 0]) {
      const got = jz(entry, { modules: files, optimize }).exports
      part.forEach((p, i) => { const r = got[`f${i}`](1), w = oracle(p.src).f(1); if (r !== w) wrong.push(`${p.name} at ${optimize}: ${r} for ${w}`) })
    }
  }
  is(wrong.length ? `${wrong.length} differ: ${wrong.slice(0, 5).join('; ')}` : '', '', `${progs.length} modules`)
})
