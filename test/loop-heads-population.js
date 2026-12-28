// What a loop's head declares runs in turn, once, ahead of the first round; its test and its step run each round. A
// counter's start, its bound, a cursor beside it and a stride are what they are when the round reads them.
//
// Each reader of a loop took its counter's start from the first declarator, its bound from the head's text, and a
// cursor's steps from the body: `for (let i = 0, v = i++; …)`, `for (let i = 0, n = 4; …) { …; n = m }` and
// `for (…; j++, r++)` ran a round too many, read a word past its end or stored past a typed array
// (src/type/canonical-bounds.js headGives, src/compile/plan/integral-loops.js, src/type/loop-versioning-nest.js).
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const DECLARED = {
  'nothing more': 'v = 1', 'a step of the counter': 'v = i++', 'a step back': 'v = i--', 'a sum given it': 'v = (i += 2)', 'a step by way of another': 'w = 1, v = w + i++', 'a step of the name it came from': 'v = q++', 'a step of a cursor': 'v = c++',
  'a store at a cursor': 'v = (b[c++] = 7)', 'a pop of an array read': 'v = xs.pop()', 'a stride of the round': 'v = 1 + (r & 1)',
}
const STARTS = { '0': '0', 'a name': 'q', 'a word': 'k | 0', 'an element': 'b[k] | 0' }
// (the bound where the test reads it, or by a name `e` of the head: what the head gives it, what a round does)
const BOUNDS = {
  'a parameter': ['n'], 'a literal': ['8'], "an array's length": ['xs.length'], "a typed array's length": ['b.length'], 'a name of a parameter': ['e', 'n'], 'a name of a literal': ['e', '4'], 'a name of a length': ['e', 'xs.length'],
  'a literal given anew': ['e', '4', 'if (i === 2) e = m;'], 'a parameter given anew': ['e', 'n', 'if (i === 2) e = m;'], 'a length that grows': ['e', 'xs.length', 'if (i < 4) e++;'], 'a literal cut short': ['e', '4', 'if (i === 1) e = 2;'], 'a name given anew each round': ['e', '4', 'e = m;'],
}
const USES = {
  'an element': 's += (xs[i] ?? 1000) + v * 7;', 'a typed element': 's += (b[i] ?? 1000) + i;', 'a store': 'a[i + 1] = i + 2;', 'a count': 's++;', 'a push': 'ys.push(i);', 'a cursor': 's += (b[c] ?? 500); c++;', 'a strided cursor': 's += (b[c] ?? 99); c += v;',
  'a strided store': 'a[c] = i; c += v;', 'a word': 'h = Math.imul(h ^ i, 31);', 'the start again': 's = s * 3 + q;',
}
const LOOPS = {
  'a for': (h, e, b) => `for (let ${h}; i < ${e}; i++) { ${b} }`, 'a while': (h, e, b) => `let ${h}; while (i < ${e}) { ${b} i++; }`, 'a for without a head': (h, e, b) => `let ${h}; for (; i < ${e}; i++) { ${b} }`, 'a for up to and at': (h, e, b) => `for (let ${h}; i <= ${e}; i++) { ${b} }`,
  'a nested for': (h, e, b) => `for (; r < 3; r++) for (let ${h}; i < ${e}; i++) { ${b} }`, 'a nested while': (h, e, b) => `for (; r < 3; r++) { let ${h}; while (i < ${e}) { ${b} i++; } }`, 'a for that steps a cursor too': (h, e, b) => `for (let ${h}; i < ${e}; i++, c++) { ${b} }`,
  'a for, down': (h, e, b) => `for (let ${h}; i > 0; i--) { ${b} }`,
}
const heads = (starts, bounds) => Object.entries(DECLARED).flatMap(([declared, d]) => starts.flatMap(([start, x]) => bounds.flatMap(([bound, [e, given, move = '']]) => Object.entries(USES).flatMap(([use, u]) => Object.entries(LOOPS).map(([form, loop]) => ({
  name: `${form} from ${start} to ${bound}, ${declared} beside: ${use}`, sides: [declared, start, bound, use, form], args: [[3, 7, 0], [5, 12, 1], [2, 14, 0], [0, 3, 2], [14, 1, 0], [9, 6, -2]],
  src: `const a = new Float64Array(12), g = new Float64Array(12), b = new Int32Array(12)
export let f = (n, m, k) => { for (let j = 0; j < 12; j++) { a[j] = 0; g[j] = 0; b[j] = j * 3 } const xs = [5, 6, 7, 8, 9], ys = []; let s = 0, c = 0, h = 7, q = k, r = 0; ${loop(form.endsWith('down') ? `i = ${given ?? e} - 1, ${d}` : `i = ${x}${given ? `, e = ${given}` : ''}, ${d}`, e, `${u} ${form.endsWith('down') ? '' : move}`)} return [s, c, h, q, ys.join(), xs.length, a.join(), g.join()].join('|') }` }))))))

// (those of the plainest loop first: from 0 to a parameter)
const HEADS = [heads(Object.entries(STARTS).slice(0, 1), Object.entries(BOUNDS).slice(0, 1)), heads(Object.entries(STARTS), Object.entries(BOUNDS))]

test(sampled('loop heads: a counter starts and ends where its round finds it'), () => {
  population('heads', HEADS.flatMap(everyPair), { configs: [0, 'size', 'speed'], own: ['a', 'b', 'g'], chunk: 6 })
})

const OUTER = {
  'a while by a truthy counter': ['let i = m; while (i) {', 'i--; }'], 'a while by halves': ['let i = n; while (i > 1) {', 'i = i / 2; }'], 'a for': ['for (let i = 0; i < n; i++) {', '}'], 'a for whose step moves r': ['for (let i = 0; i < n; i++, r++) {', '}'],
  'a for whose test moves r': ['for (let i = 0; i < n && r++ < 99; i++) {', '}'], 'a for whose head moves r': ['for (let i = 0, v = r++; i < n; i++) {', '}'], 'a while of n rounds': ['let i = 0; while (i < n) {', 'i++; }'],
}
const STEPPED = {
  'in a counted loop': 'for (let j = 0; j < m; j++) { WITHIN r++ }', 'in a loop down': 'for (let j = m; j >= 0; j--) { WITHIN r++ }', "in a nested loop's step": 'for (let j = 0; j < m; j++, r++) { WITHIN }', "in a nested loop's test": 'for (let j = 0; j < m && r++ >= 0; j++) { WITHIN }',
  "in a nested loop's head": 'for (let j = 0, w = r++; j < m; j++) { WITHIN }', 'beside a nested loop': 'for (let j = 0; j < m; j++) { WITHIN } r++;', 'in a loop by halves': 'let x = m; while (x > 1) { x = x / 2; r++ } for (let j = 0; j < m; j++) { WITHIN }',
  'in a do': 'let j = 0; do { WITHIN r++; j++ } while (j < m);', 'by three': 'for (let j = 0; j < m; j++) { WITHIN r += 3 }', 'under a test': 'for (let j = 0; j < m; j++) { WITHIN if (b[j] > 1) r++ }', 'as an index': 'for (let j = 0; j < m; j++) { WITHIN h += b[r++ & 7] }',
}
const ACCESS = { 'a store': 'a[r] = 2;', 'a store in a declaration': 'let y = (a[r] = 2);', 'a read': 'h = h + a[r];', 'a read and a store': 'a[r] = a[r] + 1;', 'a store further on': 'a[r + 1] = 3;', 'a sum kept': 'h = (h * 3 + (a[r] | 0)) | 0;' }
const WHERE = { 'ahead of the step': (s, u) => `${u} ${s.replace('WITHIN', 'h = h + b[j];')}`, 'after it': (s, u) => `${s.replace('WITHIN', 'h = h + b[j];')} ${u}`, 'in its loop': (s, u) => s.replace('WITHIN', `h = h + b[j]; ${u.replace('let y = ', '')}`) }
const CURSORS = ['Int32Array', 'Float64Array', 'Uint8Array'].flatMap(ctor => Object.entries({ 'a word': 'r0 | 0', 'a parameter': 'r0' }).flatMap(([entry, r]) => Object.entries(OUTER).flatMap(([outer, [open, close]]) => Object.entries(STEPPED).flatMap(([stepped, s]) => Object.entries(ACCESS).flatMap(([access, u]) => Object.entries(WHERE).map(([where, at]) => ({
  name: `${ctor}, ${outer}, r from ${entry} stepped ${stepped}, ${access} ${where}`, sides: [ctor, entry, outer, stepped, access, where], args: [[2, 2, 0], [3, 4, 0], [4, 3, 1], [6, 4, 0], [5, 3, 9], [1, 11, 0], [9, 2, 0], [2, 0, 12], [1, 0, 11], [4, 1, 11], [2, 0, -1], [2, 3, 2147483645]],
  src: `const a = new ${ctor}(12), b = new Int32Array([1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4]), g = new ${ctor}(6)
export let f = (n, m, r0) => { a.fill(1); g.fill(9); let r = ${r}, h = 0; ${open} ${at(s, u)} ${close} return h + '|' + r + '|' + a.join() + '|' + g.join() }` })))))))

test(sampled('loop heads: a cursor beside a nested loop is where its steps leave it'), () => {
  population('cursors', everyPair(CURSORS), { configs: [0, 'size', 'speed'], own: ['a', 'b', 'g'], chunk: 6 })
})
