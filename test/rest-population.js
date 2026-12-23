// A function held as a value, called with fewer arguments than it names, as many, and more than a closure
// call has slots for (src/compile/rest-view.js): each kind of function, each use of its rest parameter, each
// way of calling, against Node. Past the slots a rest parameter is read off the caller's own array.
import test from 'tst'
import { population, sampled } from './_population.js'

// What the rest is read as, after `k` parameters of its own.
const USES = {
  length: (r) => `${r}.length`,
  index: (r) => `[${r}[0], ${r}[7], ${r}[${r}.length - 1], ${r}[20]].join()`,
  'counted loop': (r) => `(() => { let t = ''; for (let i = 0; i < ${r}.length; i++) t += ${r}[i] + ';'; return t })()`,
  'for…of': null,
  method: (r) => `${r}.map((v) => v + 1).join()`,
  'spread on': (r) => `[...${r}, 'end'].join() + String(Math.max(...${r}))`,
  'handed on': (r) => `tell(${r})`,
}
const PARAMS = [[], ['a', 'b', 'c']]
const own = (ps) => ps.length ? `[${ps.join(', ')}].join() + '/' + ` : ''
const body = (ps, use) => use === 'for…of' ? `{ let t = 0; for (const v of r) t = t * 2 + v; return ${own(ps)}t }` : `{ return ${own(ps)}${USES[use]('r')} }`

// Each kind of function: the module's statements that make it, and the value.
const KINDS = {
  'a module function': (ps, b) => [`function rest(${[...ps, '...r'].join(', ')}) ${b}`, 'rest'],
  'a module arrow': (ps, b) => [`const rest = (${[...ps, '...r'].join(', ')}) => ${b}`, 'rest'],
  'a closure': (ps, b) => [`const make = (k) => (${[...ps, '...r'].join(', ')}) => { seen += k; ${b.slice(1)}`, 'make(1)'],
  'a method': (ps, b) => [`const holder = { k: 1, rest(${[...ps, '...r'].join(', ')}) { seen += this.k; ${b.slice(1)} }`, 'holder.rest'],
  'a bound function': (ps, b) => [`function rest(${[...ps, '...r'].join(', ')}) ${b}`, 'rest.bind(null, 40, 41)'],
}
// Each way of calling the value `g` with the list `xs`.
const CALLS = ['g(...xs)', 'g(xs[0], ...xs)', 'g.apply(null, xs)', 'g.call(null, ...xs)', 'g(xs[0], xs[1])', 'g()']
const HEAD = `let seen = 0; const tell = (xs) => xs.length + ':' + xs.join()`
const OWN = ['seen', 'tell', 'rest', 'make', 'holder', 'pick', 'other']
const LENGTHS = [0, 1, 3, 7, 8, 9, 12]

const all = []
for (const [kind, make] of Object.entries(KINDS)) for (const ps of PARAMS) for (const use of Object.keys(USES)) {
  const [decl, value] = make(ps, body(ps, use))
  // (the value is one of two, so no call of it is a call by name)
  all.push({ name: `${kind}, ${ps.length} parameters, ${use}`, args: LENGTHS.flatMap(n => CALLS.map((_, c) => [n, c])),
    src: `${HEAD}\n${decl}\nconst other = (x) => x\nconst pick = (n) => n < 99 ? ${value} : other
export const f = (n, c) => { const xs = []; for (let i = 0; i < n; i++) xs.push(i + 1); const g = pick(n); return ${CALLS.map((call, c) => `c === ${c} ? ${call}`).join(' : ')} : null }
export const g = () => seen` })
}
// The builtins that take every argument, held as values (a hypotenuse to the sixth place: its last bit is an implementation's own).
for (const [name, value] of [['Math.max', 'Math.max'], ['Math.min', 'Math.min'], ['Math.hypot', 'Math.hypot'], ['Array.of', 'Array.of']])
  all.push({ name, args: LENGTHS.flatMap(n => CALLS.map((_, c) => [n, c])), src: `const other = (x) => x\nconst pick = (n) => n < 99 ? ${value} : other
export const f = (n, c) => { const xs = []; for (let i = 0; i < n; i++) xs.push(i + 1); const g = pick(n); const v = ${CALLS.map((call, c) => `c === ${c} ? ${call}`).join(' : ')} : null; return typeof v === 'number' ? Math.round(v * 1e6) : v.join() }` })

test(sampled('a function held as a value takes every argument its call passes: as Node'), () => {
  population('rest parameters', all, { configs: [2, 'speed'], own: OWN, chunk: 37 })
  population('rest parameters, level 0 and the size tier', all.filter((_, i) => i % 3 === 0), { configs: [0, 'size'], own: OWN, chunk: 37 })
  // (alone in its module a function sets the slots of the closure calls: fewer than a joined module's)
  population('rest parameters, a module each', all.filter((_, i) => i % 9 === 1), { configs: [2], own: OWN, chunk: 1 })
})
