// A local is its function's alone, whatever module the function stands in. The compiler keeps facts by a local's name
// (its layout, whether a source of it is unseen, its sites in the summary), spelled by the number of its function in the
// program (src/prepare/ident-purity.js mintLocal): two functions of one number, the third of an imported module and the
// third of the program, gave each other's facts to their locals of one name. Here each of two modules has a function a
// body, all with a local `o`, and the second's bodies turn by one from program to program, so every body meets every
// other at one number.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { sample, sampled } from './_population.js'
import { jz } from './util.js'

const BODIES = {
  'a record': 'const o = { a: x, b: 2 }; o.a += 1; return o.a * 10 + o.b',
  'another record': 'const o = { b: x, c: 3, a: 7 }; o.b += 2; return o.b * 100 + o.c + o.a',
  'an array': 'const o = [x, 1, 2]; o.push(x); return o.length * 10 + o[3]',
  'bytes': 'const o = new Uint8Array(4); o[1] = x + 254; return o[1] + o.length',
  'doubles': 'const o = new Float64Array(3); o[1] = x + 0.5; return o[1] + o.length',
  'a text': "const o = 'long enough text' + x; return o.length + o.slice(0, 1)",
  'a Map': "const o = new Map([['k', x]]); o.set('z', 1); return o.get('k') + o.size",
  'a Set': 'const o = new Set([x, 1]); return o.size + (o.has(x) ? 10 : 0)',
  'a number': 'let o = x * 2.5; o += 1; return o',
  'an integer': 'let o = x | 0; for (let i = 0; i < 3; i++) o += i; return o',
  'a function': 'const o = mk; return o(2).p + x',
  'a BigInt': 'const o = BigInt(x) * 3n; return String(o)',
  'an instance': 'const o = new P(x); return o.go() + o.v',
  'a dictionary': "const o = {}; o['k' + x] = 5; return o['k' + x] + Object.keys(o).length",
  'nothing at first': 'let o; if (x > 0) o = { a: x }; return o ? o.a : 0',
  "a call's object": 'const o = mk(x); return o.p + 1',
}
const bodies = Object.values(BODIES), names = Object.keys(BODIES), turns = bodies.map((_, r) => r)
const own = (n) => `class P { constructor(v) { this.v = v } go() { return this.v * ${n} } }\nconst mk = (x) => ({ p: x * ${n}, q: 1 })`
const list = (name) => bodies.map((_, i) => name + i).join(', ')
const inner = `${own(3)}\n${bodies.map((b, i) => `const g${i} = (x) => { ${b} }`).join('\n')}`
const outer = (r) => `${own(5)}\n${bodies.map((_, i) => `const h${i} = (x) => { ${bodies[(i + r) % bodies.length]} }`).join('\n')}
const calls = [${list('g')}, ${list('h')}]
export const f = (i, x) => String(calls[i](x))`

test(sampled('a local is its function\'s alone over the modules of a program'), () => {
  let checks = 0
  for (const r of sample(turns, 'turns')) {
    const want = new Function(`"use strict"; const [${list('g')}] = (() => { ${inner}\nreturn [${list('g')}] })()\n${outer(r).replace('export ', '')}\nreturn f`)()
    for (const optimize of levels(0, 2, 3)) {
      const { f } = jz(`import { ${list('g')} } from 'parts'\n${outer(r)}`, { optimize, modules: { parts: `${inner}\nexport { ${list('g')} }` } }).exports
      for (let i = 0; i < 2 * bodies.length; i++) {
        const got = f(i, 4), at = i % bodies.length, body = names[(at + (i < bodies.length ? 0 : r)) % bodies.length]
        checks++
        if (got !== want(i, 4)) is(got, want(i, 4), `${body} in the ${i < bodies.length ? 'imported module' : 'program'}, beside ${names[(at + (i < bodies.length ? r : 0)) % bodies.length]}, at ${optimize}`)
      }
    }
  }
  is(true, true, `${checks} calls`)
})
