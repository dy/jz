// A module's own statements in the form the compiler takes (src/prepare/module-code.js, run-once.js): a loop
// among them is a function the start calls once, whose names are its own, and what it does the start does.
// (What such programs answer, form by form, is module-code-population's and run-once-population's.)
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { agree, funcWat, jz, oracle, wat } from './util.js'

const TABLE = `const T = new Uint32Array(256)
let c = 0
for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ c >>> 1 : c >>> 1; T[n] = c }
export const f = (x) => T[x & 255]`

test('module code: a loop\'s counters are its own, integers and no globals', () => {
  for (const optimize of levels(0, 2, 'speed')) agree(TABLE, 'f', [77], { optimize }, `at ${optimize}`)
  if (belowOpt(2)) return
  const start = funcWat(wat(TABLE, { optimize: 2 }), '__start')
  ok(/loop/.test(start), 'the loop is the start\'s')
  ok(!/f64\.(add|lt)|global\.set \$[nkc]\b/.test(start), 'no counter as a float, none in a global')
})

// The start runs once, ahead of every call of the host's: what it leaves is what the reset goes back to,
// and it is under no frame that could give memory back.
const PUSHED = `const a = []
for (let i = 0; i < 64; i++) a.push(i * 0.5)
export const f = () => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return s }`

test('module code: what a loop of the module\'s makes and writes is the start\'s, no work of the reset\'s nor of a frame\'s', () => {
  if (!belowOpt(2)) {
    const text = wat(PUSHED, { optimize: 2 })
    ok(!/global\.set \$a\b/.test(funcWat(text, '_clear$exp', '_clear')), 'the array\'s name, written as it grew, is not put back')
    ok(!/\$__r_mark|\$__root/.test(text), 'nothing of the walk from what escaped a frame')
  }
  // (one a function grows is put back)
  const src = `${PUSHED}\nexport const grow = () => { for (let i = 0; i < 100; i++) a.push(1); return a.length }`
  for (const optimize of levels(0, 2, 'speed')) {
    const { exports, memory } = jz(src, { optimize }), host = oracle(src)
    is(exports.f(), host.f(), `as the module left it at ${optimize}`)
    is(exports.grow(), 164, 'grown')
    memory.reset()
    is(exports.f(), host.f(), 'as the module left it, after a reset')
    is(exports.grow(), 164, 'grown again')
  }
})

// A module's array has its last length for the functions alone: the module's own loops read it as it grows.
const GROWING = {
  'one read past what it holds so far': `const a = []\nlet miss = 0\nfor (let i = 0; i < 64; i++) { a.push(i * 0.5); if (a[i + 1] === undefined) miss++ }
    let tail = 0\nfor (let i = 0; i < 64; i++) tail += a[i]\nexport const f = () => { let s = 0; for (let i = 0; i < 64; i++) s += a[i]; return s + miss * 1000 + tail * 7 }`,
  'one filled by its index and walked as it is': `const b = []\nlet seen = 0\nfor (let i = 0; i < 64; i++) { b[i] = i + 1; for (let j = 0; j < 64; j++) if (b[j] !== undefined) seen++ }
    export const f = () => { let s = 0; for (let i = 0; i < 64; i++) s += b[i]; return s + seen * 3 }`,
  'one pushed to by two loops, read between them': `const a = []\nfor (let i = 0; i < 3; i++) a.push(i + 0.5)\nconst before = a[5]\nlet miss = 0\nfor (let i = 0; i < 6; i++) if (a[i] === undefined) miss++
    const len = a.length\nfor (let i = 0; i < 3; i++) a.push(i + 7)\nexport const f = () => (before === undefined ? 1 : 0) + miss * 10 + len * 100 + a.length * 1000 + a[5] * 10000`,
  'rows, each made by a loop in the loop that pushes it, read past their end': `const rows = []\nfor (let i = 0; i < 4; i++) { const row = []; for (let j = 0; j < 3; j++) row.push(j + i); rows.push(row) }
    export const f = () => { let s = 0; for (let i = 0; i < 4; i++) for (let j = 0; j < 12; j++) { const v = rows[i][j]; s += v === undefined ? 1000 : v } return s }`,
  'rows filled by their index, one longer': `const rows = []\nfor (let i = 0; i < 4; i++) { const row = []; for (let j = 0; j < 3; j++) row[j] = j + i; if (i === 2) row.push(50); rows.push(row) }
    export const f = () => { let s = 0; for (let i = 0; i < 4; i++) for (let j = 0; j < 5; j++) { const v = rows[i][j]; s += v === undefined ? 1000 : v } return s }`,
}
test('module code: a loop of the module\'s reads an array as long as it has grown', () => {
  for (const [name, src] of Object.entries(GROWING)) for (const optimize of levels(0, 2, 'speed', 'size')) agree(src, 'f', [], { optimize }, `${name} at ${optimize}`)
})

// TypeScript's enum, as its compiler writes one: a function called where a `var` the module exports takes its value.
const ENUM = (mark) => `${mark}var E = (function (E) { E[E["A"] = 0] = "A"; E[E["B"] = 4] = "B"; return E })({})\nvar n = 2, m = n + 1\n${mark}var k = m * 2`
test('module code: a function called once in the value of an exported var', () => {
  const use = `export const f = (i) => E[i & 4] + E.B + k`
  const want = oracle(`${ENUM('')}\n${use}`)
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const own = jz(`${ENUM('export ')}\n${use}`, { optimize }).exports
    const imported = jz(`import { E, k } from './e.js'\n${use}`, { modules: { './e.js': ENUM('export ') }, optimize }).exports
    for (const i of [0, 4]) { is(own.f(i), want.f(i), `in the entry at ${optimize}`); is(imported.f(i), want.f(i), `in a module at ${optimize}`) }
    is(own.k, 6, 'the export itself')
  }
})
