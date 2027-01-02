// A value in every argument place. A call's arguments are held in one node (`[',', a, b]`), which elsewhere is an
// expression that yields its last part alone: a walk that took the one for the other read only the last argument, and
// `const c = s[i]; if (c !== ' ') list.push(c, i)` pushed 0 (plan/unit-codes.js), `Math.max(T[1] = x, 1)` answered what
// the element holds for what was stored (plan/literals.js, loop-cells.js). And `two(e ?? (k++, u))` with `e` known
// missing was `two(k++, u)`, until a sequence whose value is asked stood grouped (src/normalize.js). Each place has a
// function and bindings of its own: a second read of a binding hides what the first one lost.
import test from 'tst'
import { modules, sampled } from './_population.js'

// What is passed, `V`, with what stands before it in the loop's round and the test it is under.
const VALUES = {
  'a unit that is compared': { before: `const c = s[i]`, when: `c !== ' '`, V: `c` },
  'a unit chosen': { before: `const c = s[i]`, when: `i < 9`, V: `c ? c : '?'` },
  'a unit or another': { before: `const c = s[i]`, when: `i < 9`, V: `c || '?'` },
  'a unit behind a sequence': { before: `const c = s[i]`, when: `c !== ' '`, V: `(k++, c)` },
  'a unit of a walk': { each: true, before: ``, when: `c !== ' '`, V: `c` },
  'a literal unit': { before: `let c = '7'; if (i > 2) c = 'x'`, when: `c !== 'x'`, V: `c` },
  'a store to a typed array of the body': { before: `T[0] = i + n`, when: `i < 9`, V: `T[1] = T[0] + 0.5`, after: `out.push(T[1])` },
  'a store to a typed element the loop keeps': { before: `M[3] = M[3] + n`, when: `i < 9`, V: `M[3] = i + 0.5`, after: `out.push(M[3])` },
  'an update of such an element': { before: ``, when: `i < 9`, V: `M[4] += i * 77 + 0.5`, after: `out.push(M[4])` },
  'a sequence a choice comes to': { before: `const e = null`, when: `i < 9`, V: `e ?? (k++, i)`, after: `out.push(k)` },
  'a sequence a test of a kind comes to': { before: ``, when: `i < 9`, V: `typeof s === 'string' ? (k++, i + 0.5) : 2`, after: `out.push(k)` },
  'a sequence a literal choice comes to': { before: ``, when: `i < 9`, V: `true ? (k++, i) : 2`, after: `out.push(k)` },
  'a step of a cursor': { before: `k = k + B[k & 15]`, when: `i < 9`, V: `k++`, after: `out.push(k)` },
}
// Where it is passed; what the call answers, or leaves in `out`, is the place's answer.
const PLACES = {
  'a function, first': (v) => `out.push(two(${v}, i))`,
  'a function of two, alone': (v) => `out.push(two(${v}))`,
  'a function, last': (v) => `out.push(two(i, ${v}))`,
  'a function, in the middle': (v) => `out.push(three(i, ${v}, 1))`,
  'a function, before a spread': (v) => `out.push(three(${v}, ...[i, 1]))`,
  'a function, after a spread': (v) => `out.push(three(...[i], ${v}, 1))`,
  'a function that calls itself': (v) => `out.push(again(${v}, i, 2))`,
  'a closure': (v) => `const keep = (a, b) => { out.push(a, b) }; keep(${v}, i)`,
  'a method of an object': (v) => `out.push(O.join(${v}, i))`,
  'a constructor': (v) => `const p = new Pair(${v}, i); out.push(p.a, p.b)`,
  'push': (v) => `out.push(${v}, i)`,
  'push, alone': (v) => `out.push(${v})`,
  'push, in the middle': (v) => `out.push(i, ${v}, 1)`,
  'concat': (v) => `out.push([0].concat(${v}, i).join())`,
  'splice': (v) => `const l = [0, 1]; l.splice(1, 0, ${v}, i); out.push(l.join())`,
  'Map.set, a key': (v) => `const m = new Map(); m.set(${v}, i); for (const [a, b] of m) out.push(a, b)`,
  'Map.set, a value': (v) => `const m = new Map(); m.set(i, ${v}); out.push(m.get(i))`,
  'String': (v) => `out.push(String(${v}))`,
  'an array of two': (v) => `out.push([${v}, i].join())`,
  'an object of two': (v) => `const o = { a: ${v}, b: i }; out.push(o.a, o.b)`,
  'a template': (v) => `out.push(\`\${${v}},\${i}\`)`,
}
const TEXT = {
  'indexOf from': (v) => `out.push(s.indexOf(${v}, i + 1))`,
  'replace': (v) => `out.push(s.replace(${v}, '#'))`,
  'split to': (v) => `out.push(s.split(${v}, 2).join('/'))`,
  'padEnd': (v) => `out.push('x'.padEnd(i + 2, ${v}))`,
  'startsWith at': (v) => `out.push(s.startsWith(${v}, i) ? 1 : 0)`,
}
const NUMBER = {
  'Math.max, first': (v) => `out.push(Math.max(${v}, 1))`,
  'Math.max, alone': (v) => `out.push(Math.max(${v}))`,
  'Math.max, last': (v) => `out.push(Math.max(1, ${v}))`,
  'Math.max of three': (v) => `out.push(Math.max(0, ${v}, 1))`,
  'Math.min into a sum': (v) => `t += Math.min(${v}, 900); out.push(t)`,
  'Math.imul': (v) => `out.push(Math.imul(${v}, 7))`,
  'Math.hypot': (v) => `out.push(Math.hypot(${v}, 0))`,
}
const HEAD = `
const M = new Int32Array(16), B = new Int32Array(16)
for (let i = 0; i < 16; i++) B[i] = i % 3
const two = (a, b) => a + ':' + b
const three = (a, b, c) => a + ':' + b + ':' + c
const again = (a, b, n) => n > 0 ? again(a, b, n - 1) : a + ':' + b
const O = { join: (a, b) => a + ':' + b }
class Pair { constructor(a, b) { this.a = a; this.b = b } }
`
const body = ({ each, before, when, V, after = '' }, place) => `(s, n) => {
  const out = [], T = new Int32Array(4)
  let t = 0, k = n${each ? ', i = -1' : ''}
  M[3] = 1; M[4] = 2
  ${each ? 'for (const c of s) { i++' : 'for (let i = 0; i < 5; i++) {'}
    ${before}
    if (${when}) { ${place(V)}; ${after} }
  }
  return out.join('|') + ' ' + k
}`

const all = Object.entries(VALUES).map(([name, value]) => ({ name, src: HEAD + Object.values({ ...PLACES, ...(/unit/.test(name) ? TEXT : NUMBER) })
  .map((place, k) => `export const f${k} = ${body(value, place)}`).join('\n') }))

test(sampled('a value in every argument place: as Node'), () => modules('argument places', all, { configs: [0, 'size', 'speed'], args: [['a b c a', 3], ['x', 0]] }))
