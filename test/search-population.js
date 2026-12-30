// A population of searches: what an array holds, what is sought in it, how, and where the value
// comes from, each answering what Node answers.
//
// How a value is found hangs on what it is: a Number by its number (NaN by none, but `includes`
// finds it), an object, a function, a symbol, a Boolean, null, undefined or a short text by its
// bits, a longer text and a BigInt by their contents, and an array, a dictionary, a Set or a Map
// by what it is though it moved as it grew. A search asks that once of the value sought, ahead of
// its loop (module/array.js searchMatch), and an equality one of whose sides is a Number or
// missing asks nothing of the other (compile/emit/comparisons.js): what is held and what is sought
// are crossed here, of one kind and of all, so an answer taken from the wrong one shows.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// What grows stands in the first list as it was, in the second as it is.
const HEAD = `const long = (i) => 'a text of more than six letters, ' + i
const oa = { n: 1 }, ob = { n: 1 }, fa = (x) => x + 1, fb = (x) => x + 2, sa = Symbol('s'), sb = Symbol('s')
const grown = [], table = new Map(), bag = new Set(), dict = {}`
const GROW = `for (let i = 0; i < 40; i++) { grown.push(i); table.set(i, i); bag.add(i); dict['key ' + i] = i }`
const LIST = {
  numbers: ['1', '2', 'NaN', '-0', '5', '3.5', 'Infinity', '2'],
  'numbers and holes': ['1', '', 'NaN', 'undefined', 'null', '0', '1'],
  Booleans: ['true', 'false', 'true'],
  'short texts': ["'ab'", "''", "'c'", "'abcdef'", "'1'", "'ab'"],
  'long texts': ['long(1)', 'long(2)', 'long(1)'],
  BigInts: ['1n', '2n', '123456789012345678n', '1n'],
  objects: ['oa', 'ob', 'oa'],
  'what grows': ['grown', 'table', 'bag', 'dict', 'grown'],
  'functions and symbols': ['fa', 'sa', 'fb', 'sb', 'fa'],
  anything: ['1', "'ab'", 'NaN', 'long(1)', '', 'null', 'true', 'oa', '1n', 'grown', 'fa', 'sa', 'table', '0', 'undefined', "'1'", 'false', 'dict', 'long(1)', '1'],
}
// a search of the array `xs` for the value `v`, as the body of a function
const HOW = {
  indexOf: (xs, v) => `return ${xs}.indexOf(${v})`,
  'indexOf from the second': (xs, v) => `return ${xs}.indexOf(${v}, 1)`,
  lastIndexOf: (xs, v) => `return ${xs}.lastIndexOf(${v})`,
  includes: (xs, v) => `return ${xs}.includes(${v}) ? 1 : 0`,
  'includes from the second': (xs, v) => `return ${xs}.includes(${v}, 1) ? 1 : 0`,
  'a loop that breaks by ===': (xs, v) => `let i = 0; for (; i < ${xs}.length; i++) if (${xs}[i] === ${v}) break; return i`,
  'a while by !==': (xs, v) => `let i = 0; while (i < ${xs}.length && ${xs}[i] !== ${v}) i++; return i`,
  'a count by ===, the value first': (xs, v) => `let n = 0; for (let i = 0; i < ${xs}.length; i++) n = n * 2 + (${v} === ${xs}[i] ? 1 : 0); return n`,
  'a count by ==': (xs, v) => `let n = 0; for (let i = 0; i < ${xs}.length; i++) n = n * 2 + (${xs}[i] == ${v} ? 1 : 0); return n`,
  'a while by !=': (xs, v) => `let i = 0; while (i < ${xs}.length && ${v} != ${xs}[i]) i++; return i`,
  findIndex: (xs, v) => `return ${xs}.findIndex((e) => e === ${v})`,
}
const HOST = [[1], [NaN], [-0], ['ab'], ['a text of more than six letters, 1'], [undefined], [2.5]], ATOMS = [[null], [true], [false]]
const at = (list) => list.map((_, i) => [i])
// The program of a search and the calls of it, from where the value comes.
const FROM = {
  'read beside the search': (how, held, sought) => ({ args: at(sought), src: `export const f = (k) => { const v = YS[k]; ${how('XS', 'v')} }` }),
  // (one function over both lists: neither is of one kind there)
  'handed on': (how, held, sought) => ({ args: at(sought), src: `const find = (xs, v) => { ${how('xs', 'v')} }
export const f = (k) => find(XS, YS[k]) * 100 + find(YS, YS[k]) + find(XS, XS[0]) / 100` }),
  'kept in a field': (how, held, sought) => ({ args: at(sought), src: `const kept = { v: YS[0], n: 0 }
export const f = (k) => { kept.v = YS[k]; ${how('XS', 'kept.v')} }` }),
  'written out': (how, held, sought) => ({ args: [[]], src: `export const f = () => [${sought.map((v) => `(() => { ${how('XS', v || 'undefined')} })()`).join(', ')}].join()` }),
  // (a parameter that is asked for among Numbers alone is a Number at the boundary: README, Numeric export parameters)
  'from the host': (how, held) => ({ args: held === LIST.numbers ? HOST : [...HOST, ...ATOMS], src: `export const f = (v) => { ${how('XS', 'v')} }` }),
}
const ALL = Object.entries(LIST).flatMap(([held, xs]) => Object.entries(LIST).flatMap(([sought, ys]) => Object.entries(HOW).flatMap(([how, body]) =>
  Object.entries(FROM).map(([from, program]) => {
    const { args, src } = program(body, xs, ys)
    return { name: `${sought} in ${held}, ${from}, by ${how}`, sides: [held, sought, how, from], args,
      src: `${HEAD}\nconst XS = [${xs.join(', ')}]\n${GROW}\nconst YS = [${ys.join(', ')}]\n${src}` }
  }))))

test(sampled('a search finds what Node finds, whatever is held and whatever is sought'), () => {
  population('searches', everyPair(ALL), { configs: [0, 2, 'size', 'speed'], chunk: 8,
    own: ['long', 'oa', 'ob', 'fa', 'fb', 'sa', 'sb', 'grown', 'table', 'bag', 'dict', 'XS', 'YS', 'find', 'kept'] })
})
