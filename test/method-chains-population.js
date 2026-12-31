// Two methods of an array one behind the other, or a list the first makes and a loop behind it reads: the second reads
// what the first made, whatever a callback or a round does meanwhile to the array the first read, or to a name its
// callback read.
//
// A pass took `b[j]` of `const b = a.map(x => …)` for the callback's text over `a[j]` where the loop stood right behind:
// a copy by `map` whose source the loop writes over (`const old = a.map(x => x)`, `a[j] = old[j] + old[j - 1]`) read what
// the loop had just stored, an element past the end was the callback's of undefined, and a list made of each element
// (`x => [x]`) another at each read.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// what is done while the two run: a statement of a callback or a round, its index `i`
const ACTS = {
  'nothing': '', 'an element stored': 'if (i === 0) a[2] = 50;', 'the array grown': 'if (i === 1) a.push(60);', 'the array cut': 'if (i === 0) a.length = 2;', 'emptied': 'if (i === 0) a.splice(0, 4);', 'shifted': 'if (i === 0) a.shift();',
  'stored by another name': 'if (i === 0) c[2] = 50;', 'stored by a function': 'if (i === 0) g();', 'stored through a record': 'if (i === 0) h.a[2] = 50;', 'a name the callback reads': 'k = 7;',
  'told': "log += '!' + i;", 'thrown': "if (i === 1) throw new Error('t');",
}
// the first: what it makes of `a`, a callback's body ahead of its answer where it has one
const FIRST = {
  'map': (act) => `a.map((x, i) => { ${act} return x + k })`, 'filter': (act) => `a.filter((x, i) => { ${act} return x !== 2 })`, 'flatMap': (act) => `a.flatMap((x, i) => { ${act} return [x, k] })`,
  'map of an expression': () => 'a.map((x) => x + k)', 'map that copies': () => 'a.map((x) => x)', 'map to lists': () => 'a.map((x) => [x])', 'filter of an expression': () => 'a.filter((x) => x > k)',
  'slice': () => 'a.slice()', 'concat': () => 'a.concat()', 'a spread': () => '[...a]', 'Array.from': () => 'Array.from(a)',
}
const THEN = {
  'reduce': (act) => `.reduce((s, x, i) => { ${act} return s + ':' + x }, '')`, 'forEach': (act) => `.forEach((x, i) => { ${act} log += x })`, 'map': (act) => `.map((x, i) => { ${act} return x + k }).join()`,
  'filter': (act) => `.filter((x, i) => { ${act} return x > k }).join()`, 'some': (act) => `.some((x, i) => { ${act} log += x; return x > 40 })`, 'every': (act) => `.every((x, i) => { ${act} log += x; return x < 40 })`,
  'find': (act) => `.find((x, i) => { ${act} log += x; return x > 40 })`, 'findIndex': (act) => `.findIndex((x, i) => { ${act} log += x; return x > 40 })`, 'indexOf': () => '.indexOf(3)', 'join': () => ".join('-')",
  'includes': () => '.includes(3)', 'slice': () => '.slice(1).join()',
}
const LOOPS = {
  'a for': (act) => `for (let i = 0; i < b.length; i++) { log += ' ' + b[i]; ${act} }`, 'a for of': (act) => `let i = 0; for (const x of b) { log += ' ' + x; ${act} i++ }`, 'a while': (act) => `let i = 0; while (i < b.length) { log += ' ' + b[i]; ${act} i++ }`,
  'a for that writes over the array': (act) => `for (let i = 0; i < b.length; i++) { a[i] = b[i] + b[(i + b.length - 1) % b.length]; ${act} } log += a.join()`, 'a for past the end': (act) => `for (let i = 0; i < 6; i++) { log += ' ' + b[i]; ${act} }`,
  'a for that asks which': (act) => `for (let i = 0; i < b.length; i++) { log += b[i] === b[i]; ${act} }`,
}
const GRID = []
const add = (sides, text) => GRID.push({ name: sides.join(', '), sides, args: [[]],
  src: `export let f = () => { let log = '', k = 1, r = 0; const a = [1, 2, 3, 4], c = a, h = { a }, g = () => { a[2] = 50 }; try { ${text} } catch (e) { log += 'T' + e.message } return log + '|' + r + '|' + a.join() + '|' + k }` })
for (const [first, make] of Object.entries(FIRST)) for (const [name, act] of Object.entries(ACTS)) {
  const calls = act && make(act) !== make('')
  for (const [then, read] of Object.entries(THEN)) {
    add([first, name, 'in the second', then], `r = ${make('')}${read(act)}`)
    if (calls) add([first, name, 'in the first', then], `r = ${make(act)}${read('')}`)
    add([first, name, 'between', then], `const b = ${make('')}; { const i = 0; ${act} } r = b${read('')}`)
  }
  for (const [loop, walk] of Object.entries(LOOPS)) {
    add([first, name, 'in the loop', loop], `const b = ${make('')}; ${walk(act)}`)
    if (calls) add([first, name, 'in the first', loop], `const b = ${make(act)}; ${walk('')}`)
    add([first, name, 'between', loop], `const b = ${make('')}; { const i = 0; ${act} } ${walk('')}`)
  }
}

test(sampled('method chains: the second reads what the first made'), () => {
  population('method chains', everyPair(GRID), { configs: [0, 'size', 'speed'], chunk: 12 })
})
