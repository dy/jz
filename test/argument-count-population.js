// A method called on a receiver of no one kind reaches whatever it meets with the arguments the call writes out: a rest
// parameter, `arguments`, a builtin's method and a function a getter answers read a missing argument apart from one that
// is undefined (ECMA-262 10.2.11 FunctionDeclarationInstantiation, 23.1.3 on "if deleteCount is not present"), so a class
// elsewhere whose method of the name takes more says nothing of how many this call hands over
// (src/compile/emit/class-dispatch.js callDispatcher).
import test from 'tst'
import { population, sampled } from './_population.js'

// name: [a class's method of it, the receivers beside that class's instance, the calls]
const NAMES = {
  push: ['push(a, b, c) { return a + (b === undefined ? 10 : b) }', ['[1, 2]', '{ push: (...a) => a.length }'], ['7', '7, 8', '', '...ys', '1, ...ys']],
  splice: ['splice(a, b, c) { return a }', ['[1, 2, 3, 4]', '{ splice: (...a) => a.length + 40 }'], ['1', '1, 1', '1, 1, 9', '...ys']],
  concat: ['concat(a, b, c) { return a }', ['[1, 2]', "'ab'"], ['7', '', '1, 2', '...ys']],
  unshift: ['unshift(a, b) { return a }', ['[1, 2]'], ['7', '...ys']],
  fill: ['fill(a, b, c) { return a }', ['[1, 2, 3]', 'new Float64Array(3)'], ['7', '7, 1', '7, 1, 2']],
  indexOf: ['indexOf(a, b) { return a }', ['[7, 2, 7]', "'a7b7'"], ['7', '7, 1']],
  lastIndexOf: ['lastIndexOf(a, b) { return a }', ['[7, 2, 7]', "'a7b7'"], ['7', '7, 1']],
  includes: ['includes(a, b) { return a }', ['[7, undefined]', "'a7b7'"], ['7', '7, 1', '']],
  join: ['join(a, b) { return a }', ['[7, 2]'], ['', "'-'"]],
  slice: ['slice(a, b, c) { return a }', ['[7, 2, 3]', "'abcd'"], ['1', '', '1, 2', '...ys']],
  toString: ["toString(a, b) { return 'k' + a }", ['255', '[1, 2]'], ['', '16', 'undefined', 'ys[5]']],
  reduce: ['reduce(a, b, c) { return 5 }', ['[7, 2, 3]'], ['(p, q) => p + q', '(p, q) => p + q, 100']],
  set: ['set(a, b, c) { return a }', ['new Map([[1, 2]])'], ['1, 2', '1']],
  at: ['at(a, b, c) { return a }', ['[7, 2]', "'xy'"], ['', '1', '-1']],
  m: ['m(a = 1, b = 2) { return a * 10 + b }', ['{ m: (...a) => a.length }', '{ m(...a) { return a.length + 50 } }', '{ m: function () { return arguments.length + 200 } }'],
    ['', '1', '1, 2', '1, 2, 3', '...ys', '5, ...ys', '...ys, 6']],
}
const all = Object.entries(NAMES).flatMap(([name, [method, beside, calls]]) => calls.map(args => {
  // `R` takes a rest parameter, `G` answers the name through a getter
  const makes = [...beside, 'new K(1)', 'new R(1)', 'new G(1)']
  return { name: `x.${name}(${args})`, args: makes.map((_, i) => [i]), src: `class K { constructor(v) { this.v = v } ${method} }
class R { constructor(v) { this.v = v } ${name}(a, ...r) { return r.length + 1000 } }
class G { constructor(v) { this.v = v } get ${name}() { return (...a) => a.length + 3000 } }
const ys = [1, 9]
const make = (i) => ${makes.map((r, i) => `i === ${i} ? ${r[0] === '{' ? `(${r})` : r} : `).join('')}null
const go = (x) => x.${name}(${args})
const show = (x) => Array.isArray(x) || ArrayBuffer.isView(x) ? '[' + [...x].map(e => String(e)).join() + ']' : String(x)
export let f = (i) => { const x = make(i), r = go(x); return (r instanceof Map ? 'a Map' : show(r)) + '|' + (Array.isArray(x) || ArrayBuffer.isView(x) ? show(x) : '') }` }
}))

test(sampled('a call hands over the arguments it writes out'), () => population('argument counts', all, { configs: [2], chunk: 1 }))
test(sampled('a call hands over the arguments it writes out, at the other levels'), () =>
  population('argument counts, by level', all.filter((_, i) => i % 3 === 0), { configs: [0, 'size', 'speed'], chunk: 1 }))
