// What a loop's head and the declarations around it say of the loop holds where nothing gives it anew: the bound the
// head declares, the counter's start, a stride, a cursor stepped beside them. Each program answers what Node answers.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { oracle, run } from './util.js'

/** Rows `[name, source of f, …calls]`, each call its arguments. */
const check = (rows) => {
  for (const [name, src, ...calls] of rows) for (const optimize of levels(0, 2, true, 'size', 3)) {
    const want = oracle(src), got = run(src, { optimize })
    for (const args of calls) is(got.f(...args), want.f(...args), `${name} at ${optimize}: f(${args})`)
  }
}

test('loop heads: a bound the head declares bounds nothing once it is given anew', () => check([
  // (forty stores under a bound of four, past the array of eight, went into the one beside it)
  ['a store under a literal, the body giving it anew', `export let f = (m) => {
    const a = new Float64Array(8), b = new Float64Array(64); let s = 0
    for (let i = 0, n = 4; i < n; i++) { a[i] = i; if (i === 2) n = m }
    for (let i = 0; i < 64; i++) s += b[i]
    return [a.join(), s].join('|')
  }`, [40], [6], [3]],
  ['a read of an array under one', `export let f = (m) => {
    const xs = [1, 2, 3, 4, 5]; let out = ''
    for (let i = 0, n = 4; i < n; i++) { out += xs[i] + ','; if (i === 2) n = m }
    return out
  }`, [7], [5], [0]],
  ['a later declarator giving it anew', `export let f = (m) => {
    const xs = [1, 2, 3, 4, 5]; let out = ''
    for (let i = 0, n = 4, v = (n = m); i < n; i++) out += xs[i] + ','
    return out
  }`, [7], [2]],
]))

test('loop heads: an array built by pushes is as long as its loop runs, its counter moved by the head included', () => check([
  // (taken for four long, its last element was read out of the memory past it)
  ['a counter a later declarator steps back', `const mk = () => { const a = []; for (let i = 0, v = i--; i < 4; i++) a.push(i); return a }
    export let f = () => { const a = mk(); let s = ''; for (let i = 0; i < a.length; i++) s += a[i] + ','; return s + a.length }`, []],
  ['one it steps on', `const mk = () => { const a = []; for (let i = 0, v = i++; i < 4; i++) a.push(i); return a }
    export let f = () => { const a = mk(); let s = ''; for (let i = 0; i < a.length; i++) s += a[i] + ','; return s + a.length }`, []],
  ['one it gives anew', `const mk = () => { const a = []; for (let i = 0, v = (i = 2); i < 4; i++) a.push(i); return a }
    export let f = () => { const a = mk(); let s = ''; for (let i = 0; i < 6; i++) s += a[i] + ','; return s + a.length }`, []],
]))
