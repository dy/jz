// A value whose text is known at compile time (a literal, JSON.parse of a constant) and written again: at its name, at a
// place inside it, by a closure, a callee or another name of it, in a function, in the module and on a function. What it
// was first made of is then one of the things it may hold, so its fields are read by name, by the list of its keys and as
// text the way Node reads them (the layout is the summary's to name, src/summary/query.js sidOf).
import test from 'tst'
import { population, sampled } from './_population.js'

const FIRST = { literal: t => t, JSON: t => `JSON.parse('${t}')` }
const RECORDS = ['{ b: 5 }', '{}', '{ a: "s", b: "t" }']
// [the first value, the place written in it, what is written there, a whole new value that holds it, the record read]
const SHAPES = [
  ['{"a":1,"b":2}', '', RECORDS, w => w, 'o'],
  ['{"p":{"a":1,"b":2}}', '.p', RECORDS, w => `{ p: ${w} }`, 'o.p'],
  ['[{"a":1,"b":2},{"a":3,"b":4}]', '[1]', RECORDS, w => `[{ a: 1, b: 2 }, ${w}]`, 'o[1]'],
  ['{"a":1,"b":2}', '.b', ['"q"', 'null', '[1, 2]'], w => `{ b: ${w} }`, 'o'],
]
const READS = {
  names: r => `[${r}.b, ${r}.a, typeof ${r}.b, ${r}.b == null].join('|')`,
  keys: r => `Object.keys(${r}).join()`,
  text: r => `JSON.stringify(${r})`,
}
// the ways to write the name take the whole new value, the ways to write the place the part
const NAME = {
  'the name': (d, w, r) => `export let f = (x) => { let o = ${d}; if (x) o = ${w}; return ${r} }`,
  'a var': (d, w, r) => `export let f = (x) => { var o = ${d}; if (x) { o = ${w} } return ${r} }`,
  'the name, by a closure': (d, w, r) => `export let f = (x) => { let o = ${d}; const h = () => { o = ${w} }; if (x) h(); return ${r} }`,
  'the module\'s name': (d, w, r) => `let o = ${d}\nconst h = () => { o = ${w} }\nexport let f = (x) => { if (x) h(); return ${r} }`,
  'a function\'s property': (d, w, r) => `const k = (y) => y\nk.o = ${d}\nk.set = () => { k.o = ${w} }\nexport let f = (x) => { if (x) k.set(); return ${r.replace(/\bo\b(?=[.[),])/g, 'k.o')} }`,
}
const PLACE = {
  'a place': (d, at, w, r) => `export let f = (x) => { let o = ${d}; if (x) o${at} = ${w}; return ${r} }`,
  'a place, by a callee': (d, at, w, r) => `const h = (q) => { q${at} = ${w} }\nexport let f = (x) => { let o = ${d}; if (x) h(o); return ${r} }`,
  'a place of the module\'s': (d, at, w, r) => `const o = ${d}\nconst h = () => { o${at} = ${w} }\nexport let f = (x) => { if (x) h(); return ${r} }`,
  'a place, by another name': (d, at, w, r) => `const o = ${d}\nconst q = o\nexport let f = (x) => { if (x) q${at} = ${w}; return ${r} }`,
}
const all = Object.entries(FIRST).flatMap(([kind, first]) => SHAPES.flatMap(([text, at, news, whole, rec]) => news.flatMap(w =>
  Object.entries(READS).flatMap(([how, read]) => {
    const row = (way, src) => ({ name: `${kind} ${text}, ${way} written ${w}, its ${how} read`, src, args: [[0], [1], [0]] })
    return [
      ...Object.entries(NAME).map(([way, make]) => row(way, make(first(text), whole(w), read(rec)))),
      ...(at ? Object.entries(PLACE).map(([way, make]) => row(`${way} ${at}`, make(first(text), at, w, read(rec)))) : []),
    ]
  }))))

test(sampled('a record known at compile time and written again'), () => population('known records', all, { configs: [2], chunk: 1 }))
test(sampled('a record known at compile time and written again, at the other levels'), () =>
  population('known records, by level', all.filter((_, i) => i % 4 === 0), { configs: [0, 'size', 'speed'], chunk: 1 }))
