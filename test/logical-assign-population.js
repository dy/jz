// The value of `t ||= v`, `t &&= v` and `t ??= v` (ECMA-262 13.15.2 AssignmentExpression): what the target held
// where the test keeps it, the right side then not evaluated and the target not written, else what was stored.
// Each is itself: a truth value beside a number is no number, whatever the target is, a setter's answer no part.
import test from 'tst'
import { modules, sampled } from './_population.js'

const SHOW = "const show = (v) => typeof v + ' ' + (typeof v === 'object' && v !== null ? 'heap' : typeof v === 'bigint' ? v + 'n' : v)"
const HELD = ['true', 'false', '1', '0', 'NaN', "'s'", "''", 'null', 'undefined', '[1]', '5n', '0n']
const RIGHT = ['2', '0', 'true', 'false', "'r'", 'null', 'undefined', '[2]', '7n', 'never()']
const OPS = ['||=', '&&=', '??=']
// [name, what runs ahead with the held value H, the target, how it reads after]; `$` is the function's own number
const TARGETS = [
  ['a local', (H) => `let t = ${H}`, 't', 't'],
  ['a captured local', (H) => `let t = ${H}; const get = () => t`, 't', 'get()'],
  ["a closure's own", (H) => `let t = ${H}; const run = (g) => g()`, 't', 't', (E) => `run(() => ${E})`],
  ["a module's name", (H) => `m$ = ${H}`, 'm$', 'm$', null, 'let m$'],
  ['a parameter', (H) => ``, 't', '0', null, '', (H, body) => `const g = (t) => { ${body} }\nreturn g(${H})`],
  ['a field', (H) => `const o = { p: ${H}, q: 1 }`, 'o.p', 'o.p'],
  ["a made object's field", (H) => `const o = mk$(i)`, 'o.p', 'o.p', null, (H) => `const mk$ = (i) => ({ q: i, p: ${H} })`],
  ["an instance's field", (H) => `const o = new C$()`, 'o.p', 'o.p', null, (H) => `class C$ { constructor() { this.p = ${H} } }`],
  ["a method's own field", (H) => `const o = new C$()`, 'this.p', 'o.p', (E) => 'o.go()', (H, E) => `class C$ { constructor() { this.p = ${H} } go() { return ${E} } }`],
  ["a literal's accessor", (H) => `let w = 'none'; const o = { get p() { return ${H} }, set p(v) { w = v } }`, 'o.p', 'w'],
  ["an accessor over data", (H) => `let w = 'none'; const o = { p: 3, get p() { return ${H} }, set p(v) { w = v } }`, 'o.p', 'w'],
  ["an instance's accessor", (H) => `const o = new C$()`, 'o.p', 'o.w', null, (H) => `class C$ { constructor() { this.w = 'none' } get p() { return ${H} } set p(v) { this.w = v } }`],
  ["a method's own accessor", (H) => `class C { constructor() { this.w = 'none' } get #p() { return ${H} } set #p(v) { this.w = v } go() { return @E } }\nconst o = new C()`, 'this.#p', 'o.w', (E) => 'o.go()'],
  ['an element', (H) => `const a = [${H}, 5]`, 'a[i - i]', 'a[0]'],
  ['a key', (H) => `const o = { p: ${H}, q: 1 }, k = i ? 'p' : 'q'`, 'o[k]', 'o.p'],
  ["a class's field", (H) => `C$.p = ${H}`, 'C$.p', 'C$.p', null, `class C$ { static p = 3 }`],
]
// how the value is read, `r` the text it leaves
const READ = [
  (E) => `const r = show(${E})`, (E) => `const v = ${E}; const r = show(v)`, (E) => `const r = typeof (${E})`, (E) => `const r = show([${E}, 5][i - i])`,
  (E) => `const r = show({ p: ${E} }.p)`, (E) => `const r = (${E}) === true`, (E) => `const r = (${E}) ? 1 : 2`, (E) => `${E}; const r = ''`, (E) => `const r = String(${E})`,
]
const all = []
TARGETS.forEach(([target, ahead, T, after, call, decl, wrap], a) => OPS.forEach((op, b) => {
  const fns = []
  HELD.forEach((H, c) => RIGHT.forEach((V, d) => {
    if ((a + b + c + d) % 3) return
    const n = fns.length, own = (s) => (s ?? '').replaceAll('$', n)
    const E = `${T} ${op} ${V}`, value = call ? call(E) : E
    const D = own(typeof decl === 'function' ? decl(H, E) : decl), pre = own(ahead(H).replace('@E', E))
    const body = `${own(READ[(a + b + c + d * 2) % READ.length](value))}; return r + ', then ' + show(${own(after)})`
    fns.push(`${D}\nexport const f${n} = (i) => { ${wrap ? wrap(H, body) : `${pre}\n${body}`} }`)
  }))
  all.push({ name: `${target}, ${op}`, src: `const never = () => { throw new RangeError('no') }\n${SHOW}\n${fns.join('\n')}` })
}))

test(sampled('the value of a logical assignment: as Node'), () => modules('logical assignments', all, { configs: [2], args: [[1]] }))
test(sampled('the value of a logical assignment, at the other levels: as Node'), () => modules('logical assignments, by level', all.filter((_, i) => i % 3 === 1), { configs: [0, 'size', 'speed'], args: [[1]] }))
