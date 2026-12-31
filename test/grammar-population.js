// The grammar, asked of an implementation that is not jz's own: acorn, whose tree and jz's are brought to one form
// (test/_estree.js). Every statement beside every continuation, programs a token or two away from valid ones, the least
// program each rule refuses and the repository's own sources: what one of the two refuses the other refuses, and what
// both take they read alike. Where acorn departs from the standard V8 settles it, and what jz refuses of valid code by
// choice is listed (LOUD).
import test from 'tst'
import { is } from 'tst/assert.js'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { parse as acorn, tokenizer } from 'acorn'
import { program } from '../src/grammar.js'
import '../src/parse.js'
import { differ, fromEs, fromJz } from './_estree.js'

const ROOT = join(import.meta.dirname, '..')

// Valid code jz refuses, saying so: import attributes; a value's name bound or stored to (`let undefined`, `NaN = 1`)
// but as a parameter, or an arrow function's read by its defaults; a function as an `if`'s body (B.3.3); a setter's comma
// behind its parameter (V8 takes it, 15.4 does not).
const LOUD = (said, src) => /import attributes|is a value's name|whose defaults read the value|setter must have exactly one parameter/.test(said) ||
  /invalid assignment target/.test(said) && /\b(undefined|NaN|Infinity)\b/.test(src) || /function declaration requires a block/.test(said) && /\b(if|else)\b/.test(src)

const theirs = (src, sourceType) => { try { return fromEs(acorn(src, { ecmaVersion: 'latest', sourceType, allowHashBang: false })) } catch { return null } }
const taken = (src) => { try { return !!new Script(src) } catch { return false } }
// V8's word: of a module's code as strict code, an async function's where it awaits, null where it holds an import or an
// export (V8 speaks of what stands behind an `export default` where it refuses that).
const v8 = (src, goal) => {
  if (goal !== 'module') return taken(src)
  const text = src.replace(/\bexport default\b/g, '_ ='), strict = `'use strict';\n${text}\n`
  if (/\b(import|export)\b/.test(text)) return null
  return taken(/\bawait\b/.test(text) ? `(async () => {${strict}})` : strict) ? text === src && !/\breturn\b/.test(src) || null : false
}
const GOALS = { script: ['script'], module: ['module'], jz: ['script', 'module'] }

// What is wrong of jz's reading of `src` in a goal, null for nothing. In jz's own goal a source is a script or a
// module: it is taken where one of the two goals takes it, its tree one of theirs.
const wrong = (src, goal) => {
  const read = GOALS[goal].map(g => theirs(src, g)).filter(t => t)
  let tree
  try { tree = fromJz(program(src, goal, 0)) } catch (e) {
    const said = e.message.split('\n')[0]
    if (e.name !== 'SyntaxError' && !/import attributes/.test(said)) return `${e.name}: ${said}`
    // (a top-level `await` before what may be an operand is the operator: a script's name `await` is not asked for)
    if (!read.length || LOUD(said, src) || goal === 'jz' && /\bawait\b/.test(src) || GOALS[goal].every(g => v8(src, g) === false)) return null
    return `refused: ${said}`
  }
  if (!read.length) return GOALS[goal].some(g => v8(src, g)) ? null : 'taken'
  let part
  for (const t of read) if (!(part = differ(t, tree))) return null
  return `read otherwise: ${JSON.stringify(part.a)} is ${JSON.stringify(part.b)}`
}
const told = (goal, src, what) => `${goal} ${JSON.stringify(src.slice(0, 240))} ${what}`.slice(0, 500)

const HEADS = [
  'var x', 'let x', 'const x = 1', 'var x = 1', 'let x = a', 'let x = () => {}', 'let x = a => {}', 'let x = () => a', 'let x = async () => {}',
  'let x = async a => {}', 'let x = function () {}', 'let x = class {}', 'let x = {}', 'let x = { a: 1 }', 'let x = []', 'let [x] = a', 'let { x } = a',
  'x = () => {}', 'x = () => a', 'x = a', 'x', 'x.y', 'x()', 'x++', '--x', '(x)', '(() => {})', '() => {}', 'a => {}', 'async () => {}', '1', "'s'", '`t`', '/r/', '/r/g', 'this', 'null', 'true',
  'if (a) {}', 'if (a) b', 'if (a) b; else c', 'if (a) {} else {}', 'while (0) {}', 'while (0) b', 'do {} while (0)', 'do b; while (0)', 'for (;0;) {}', 'for (;0;) b',
  'for (const k in a) {}', 'for (const k of []) {}', 'switch (a) {}', 'switch (a) { case 1: b }', 'try {} finally {}', 'try {} catch {}', 'try {} catch (e) { b }',
  'function f() {}', 'function* f() {}', 'async function f() {}', 'async function* f() {}', 'class A {}', 'class A { m() {} }', '{}', '{ a }', '{ a; b }', '{ let q }', 'L: a', 'L: {}', 'L: for (;0;) {}',
  'throw a', 'throw new a', 'debugger', 'return', 'return a', 'return () => {}', 'return function () {}', 'new a', 'new a()', 'typeof a', '-a', '!a', 'void 0', 'delete a.b', 'a ? b : c', 'a, b', 'a = b', 'a += b', 'a && b', 'a ?? b', 'a ** b',
  'a?.b', 'a?.()', 'a`t`', '[a] = b', '({ a } = b)', 'a[0]', 'a.b.c()', 'yield', 'yield a', 'await a', 'let', 'var x = 1, y',
]
const NEXT = [
  '| 1', '+ 1', '- 1', '* 2', '/ 2', '% 2', '** 2', '< 1', '> 1', '<= 1', '>= 1', '== 1', '!= 1', '=== 1', '!== 1', '& 1', '^ 1', '<< 1', '>> 1', '>>> 1', '&& 1', '|| 1', '?? 1',
  'instanceof a', 'in a', ', b', '? 1 : 2', '.y', '?.y', '?.[0]', '[0]', '[0, 1]', '(1)', '()', '(a, b)', '`t`', '++', '--', '++b', '--b', '= 1', '+= 1', '&&= 1', '=> 1', '=> {}',
  'b', '1', "'s'", '{}', '{ b }', '/r/', '/r/g', 'let q = 1', 'var q', 'const q = 1', 'if (b) {}', 'while (0) {}', 'function g() {}', 'class B {}', 'return', 'new b', '!b', '~b', 'typeof b', 'this', 'async () => {}', 'function () {}', 'of b', 'as b', 'else {}', '.5', ';', ':',
]
test('grammar: what follows a statement, on its line and on the next', () => {
  const found = []
  for (const goal of ['script', 'module']) for (const sep of [' ', '\n']) for (const head of HEADS) for (const next of NEXT) {
    const src = `let x, q; function F(a, b) { ${head}${sep}${next} }`, what = wrong(src, goal)
    if (what) found.push(told(goal, `${head}${sep}${next}`, what))
  }
  is(found.slice(0, 20), [], `${found.length} of ${2 * 2 * HEADS.length * NEXT.length}`)
})

// Valid programs, the grammar's productions among them, a line each (`⏎` a line's end, `␍` a carriage return).
const programs = (text) => text.split('\n').map(line => line.replaceAll('⏎', '\n').replaceAll('␍', '\r'))
const VALID = programs(`let a = 1, b
let [a, , b = 2, ...c] = d
let { a, b: c, d = 3, [e]: f, g: { h }, ...i } = j
const f = (x, y = 2, ...z) => { return x }
const f = ({ a }, [b]) => ({ a, b })
const f = async x => await x
const f = async (x, y = x) => {}
const f = async function* g(a) { yield a; yield* b; yield }
function f(a, b) { 'use strict'; return }
function f(a, a) { return arguments }
function* f() { const x = yield a; return (yield) + 1 }
async function f() { for await (const x of y) await x }
class A extends B { constructor() { super(); this.x = 1 } m(a) {} static s() {} get v() { return 1 } set v(x) {} static get w() {} }
class A { *g() {} async h() {} async *i() {} x = 1; static y = 3; static { z } [k]() {} 'str'() {} 12() {} y; static q }
class A { #p = 2; #m() {} static #s; has(o) { return #p in o && o.#p + this.#m() } get #g() { return 1 } set #g(v) {} }
class A { #\\u0061; 1n() {} m() { return this.#a } }
const A = class B extends (a, b) { static async *[c](d) {} }
if (a) b; else c
if (a) { b; c } else if (d) {} else { e }
if (a) a⏎else;⏎if (a) a
for (let i = 0, n = 3; i < n; i++) b
for (var i = 0 in {}) ;
for (;;) { break }
for (;⏎a;⏎b) c
for (⏎;⏎a⏎;) b
for (;a;⏎b) c
for (let a = of;;) a
for (using of = null;;) ;
for (const k in o) { continue }
for (k of o) ;
for (let [a, b] of c) d
for (a.b of c) d
for ([a, b.c] of d) ;
while (a) ;
do b; while (a) c
do { b; c } while (a)
switch (a) { case 1: b; c; break; case 2: { d } default: e }
try { a } catch (e) { b } finally { c }
try { a; b } catch { c }
try { a } catch ({ b, c: [d] }) { var a }
throw new Error('x')
L: for (;;) { break L; continue L }
M: { N: { break M } }
x = a ? b : c ? d : e
x = a || b && c | d ^ e & f == g < h << i + j * k ** l
x = (a ?? b) || c
a ||= b, c &&= d, e ??= f, g **= h, i >>>= j
a?.b?.[c]?.(d).e
a.b.c(d, e)(f)[g]
a(...b, c, ...d,)
a(...[],)⏎{}
x = [1, , 2, ...a, ]
({ a, b: 1, 'c': 2, 3: 4, [d]: 5, ...e, f() {}, get g() { return 1 }, set g(v) {}, async h() {}, *i() {}, async *j() {} })
({ get, set, async, static: 1, of, get: 2, set() {}, async() {}, get get() {}, __proto__: null })
({ __proto__: a, __proto__() {}, ['__proto__']: b, async __proto__() {} })
({ a, b: { c = 1 }, ...d } = e);
({ [([...a,]).length]: b }) => b
[a, b = 1, [c], ...d] = e
x = \`a\${b}c\${{ d: \`\${e}\` }}f\`
x = \`a␍⏎b␍c\`
tag\`a\${b}c\${1}\`
tag\`a\${"b"}\\u\${c}\`
a.b\`c\`(d)
x = /[/\\]]+(?:a|b)*?(?<n>c)\\k<n>(?=d)(?!e)(?<=f)/gimsuy
x = /\\u{61}[\\p{L}a-z\\-\\&^]/v
x = a / b / c, y = a++ / 2
if (a & /=/) a
//'⏎a++ / b
x = -a ** (-b), y = - -a + +b - ~c, z = !d
typeof a, void 0, delete a.b, delete a[b], delete 1e999
a++, --b, c.d++, ++e[f]
a++⏎(b)
a = !b + c++⏎[d]
{} (a)()
{}⏎[a]
{} /a/g
{} () => a
a⏎.5
new A, new A(), new A(1, ...b), new A.B(1), new (f())(), new new A()()
function f() { return new.target }
function f() { return new/**/./**/target }
x = 1.5e3 + 0x1F + 0b11 + 0o17 + 1_000 + .5 + 5. + 10n
x = 1..a + 0..b + a?.5:1
x = 'a\\nb\\x41\\u0041\\u{1F600}\\⏎c' + "d\\0"
x = '\\\u2028\\\u2029\\␍⏎\\q'
x = y => z => ({}), w = () => () => {}
x = () => function () {}()
x = (a, b), y = (a), z = ((c)).d
x = a in b, y = c instanceof d
x = function () {}, y = function* g() {}, z = async () => {}
(function () {})(), (() => {})(), !function () {}()
{ let a; function f() {} class B {} }
a\\u0062 = \\u{61}, x.if = y.class
/* a */ x // b
debugger; ;; x
a;⏎;
{ a;⏎; }
if (a) ; else ;
var a; var a; function a() {}
var undefined; var a, undefined = void 0
function f(undefined, NaN) { return [undefined, { undefined }, { a: NaN }, Infinity] }
(function (undefined) { 'use strict' })(), (undefined = 1, [NaN = 2], { Infinity }) => undefined
x = { a: function () {}, b: () => {}, c: class {} }
let async; async = 1; async (x); async⏎x
async;⏎function a() {}
let get, set, of, from, as, target
using: { x }
function f() { { using x = y } }`)
// Sloppy code's own, and a module's.
const SLOPPY = programs(`with (a) b
x = 077 + 08.5 + "\\101" + "\\033[" + "\\3"
var let = 1; let⏎x
yield = 1, yield: x, static = implements
(a) ? yield : x
function f(a, a) { delete a; return arguments.callee }
function f() { yield }
L: function f() {}
var eval, arguments; eval = 1
await: x; await = 2
class A { static { (function await() {}) } }
var a; function a() {} import(b)
for (let in x) ;
for (var a = 1 in b) ;
if (a) let⏎x`)
const MODULE = programs(`import a from 'b'
import * as a from 'b'
import a, { b, c as d, 'e' as f, default as g } from 'h'
import a, * as b from 'c'; import 'x'
import { if as a } from 'b'
export const a = 1; export { a as b, a as 'c d' }
export * from 'x'; export * as y from 'x'; export { a, default as b } from 'x'
export * as class from 'a'
export default function () {}
export default class {}
export default async () => {}
export default (a, b); export function f() {} export class A {}
export default/\`/
for (var a;;) ; export { a }
x = await a; for await (const b of c) await b; await using d = e; using f = g
import('x').then(a => a), import.meta.url`)

// (a fixed sequence: xorshift32)
const random = (s) => (n) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n }
const TOKENS = (`( ) [ ] { } ; , . ... ? : :: => = == === != !== + - * / % ** ++ -- += -= *= &&= ||= ??= && || ?? ?. ! ~ < > <= >= << >> >>> & | ^ \` \${ @ #
  a b x f async await yield let const var using of in instanceof typeof void delete new this super null true false undefined NaN arguments eval static get set constructor prototype __proto__
  function class extends return if else for while do break continue switch case default try catch finally throw debugger with import export from as enum package interface
  0 1 0x1f 07 08 1n .5 1. 1e3 1_0 'a' "b" 'use strict' /r/ /r/g \`t\` \`t\${x}u\` #p => () [] {} (a) (a,b) [a] {a} {a:b} {a=1} ...a a:b a=b a,b ;; \\u0061 l\\u0065t`).split(/\s+/)
  .concat(['\n', '\n', '\n', ' ', '//c\n', '/*\n*/', '/**/', '\u2028', '\r\n'])
const spans = (src, sourceType) => { const out = []; try { for (const t of tokenizer(src, { ecmaVersion: 'latest', sourceType })) out.push([t.start, t.end]) } catch {} return out }
// One token of a program left out, doubled, exchanged with the next, put in, put in another's place, or another of its own there.
const mutate = (src, at, rnd) => {
  const i = rnd(at.length), [a, b] = at[i], text = src.slice(a, b), token = TOKENS[rnd(TOKENS.length)]
  switch (rnd(8)) {
    case 0: return src.slice(0, a) + src.slice(b)
    case 1: return `${src.slice(0, b)} ${text}${src.slice(b)}`
    case 2: { const [c, d] = at[i + 1] ?? at[i]; return `${src.slice(0, a)}${src.slice(c, d)} ${src.slice(b, c)}${text}${src.slice(d)}` }
    case 3: case 4: return `${src.slice(0, a)} ${token} ${src.slice(a)}`
    case 5: case 6: return `${src.slice(0, a)}${token} ${src.slice(b)}`
    default: { const [c, d] = at[rnd(at.length)]; return `${src.slice(0, a)}${src.slice(c, d)} ${src.slice(b)}` }
  }
}
test('grammar: programs a token or two away from valid ones', () => {
  const rnd = random(2654435761), found = []
  let asked = 0, both = 0
  for (const [goal, seeds] of [['script', [...VALID, ...SLOPPY]], ['module', [...VALID, ...MODULE]], ['jz', [...VALID, ...SLOPPY, ...MODULE]]]) for (const seed of seeds) {
    is(wrong(seed, goal), null, told(goal, seed, 'as written'))
    const at = spans(seed, goal === 'module' ? 'module' : 'script')
    for (let k = 0; k < 160 && at.length; k++) {
      let src = mutate(seed, at, rnd)
      if (rnd(3) === 0) { const again = spans(src, goal === 'module' ? 'module' : 'script'); if (again.length) src = mutate(src, again, rnd) }
      const what = wrong(src, goal)
      asked++
      if (what) found.push(told(goal, src, what))
    }
  }
  is(found.slice(0, 20), [], `${found.length} of ${asked}`)
})

// Each refusal, by the least programs that earn it: in any goal; of what sloppy code may hold and strict code not; of a
// module's code; in a script; and of valid code, by choice.
const REFUSED = {
  any: [
    ['unterminated block comment', 'a /* b'],
    ['Unexpected character', 'a \u0001 b'],
    ['an escape in a name spells a character of names', '\\u0020a', 'a\\u002d', 'a\\x61'],
    ['a numeric separator stands between two digits', '1__0', '1_', '0x_1', '1_.5', '1._5', '1e_5'],
    ['a digit of base 16 is expected', '0x', '0xg'], ['a digit of base 2 is expected', '0b'], ['a digit of base 8 is expected', '0o'],
    ['no number with a leading zero, sloppy code none with a separator', '01n', '08_1'],
    ['a digit of the exponent is expected', '1e', '1e+', '1ea'],
    ['a name or a digit cannot follow a number at once', '3in []', '1a', '0b12', '0o18', '5n1', '1\\u0061'],
    ['line terminator in string literal', "'a\nb'", '"a\rb"'], ['unterminated string literal', "'a", "'a\\"],
    ['invalid hexadecimal escape', "'\\x1'", "'\\xg0'"], ['invalid Unicode escape', "'\\u12'", "'\\u{}'", "'\\u{110000}'"],
    ['unterminated template literal', '`a', '`${a}'], ['legacy escape in a template', '`\\1`', '`\\00`'], ['invalid hexadecimal escape in a template', '`\\x1`'],
    ['line terminator in regular expression', '/a', '/a\n/', '/[/', '/a\\\n/'],

    ['regular expression quantifier range is reversed', '/a{2,1}/'],
    ['invalid regular expression group name', '/(?<1>a)/', '/(?<>a)/', '/(?<a/', '/(?<a b>)/'],
    ['invalid regular expression Unicode escape', '/\\u{}/u', '/\\u1/u'], ['regular expression Unicode escape is out of range', '/\\u{110000}/u'],
    ['legacy decimal escape is invalid', '/\\1/u', '/[\\1]/u'],
    ['in Unicode regular expression', '/\\a/u', '/\\-/u', '/[\\B]/u', '/\\c1/u', '/\\x1/u', '/\\p/u', '/\\k/u', '/\\00/u'],
    ['regular expression character range is bounded by a set', '/[\\d-z]/u', '/[a-\\w]/u'],
    ['regular expression character range is reversed', '/[z-a]/', '/[\\u{2}-\\u{1}]/u', '/[\\x62-a]/'],
    ['regular expression quantifier has no target', '/+/', '/a**/', '/(?:+)/', '/^*/', '/a|*/', '/\\b+/'],
    ['invalid regular expression group', '/(?a)/', '/(?ii:a)/', '/(?-:a)/', '/(?i-i:a)/', '/(?/'],
    ["duplicate regular expression group 'a'", '/(?<a>)(?<a>)/', '/(?<a>)(?<\\u0061>)/'],
    ['regular expression group closed and not opened', '/)/', '/a)/'], ['regular expression group opened and not closed', '/(/', '/(?:a/'],
    ['lookbehind assertion cannot be quantified', '/(?<=a)*/', '/(?<!a)?/'], ['assertion cannot be quantified in Unicode regular expression', '/(?=a)*/u'],
    ['of its own is invalid in Unicode regular expression', '/{/u', '/}/u', '/]/u'],
    ['regular expression backreference to a group the pattern has not', '/\\k<b>(?<a>)/', '/\\k<a>/u', '/(?<a>)\\k/'],
    ["stands behind a backslash in a class of a regular expression with the flag 'v'", '/[(]/v', '/[a-]/v', '/[a!!b]/v', '/[^^^a]/v', '/[a-|]/v'], ['regular expression class opened and not closed', '/[[a]/v'],
    ["invalid regular expression flag 'a'", '/a/a'], ["duplicate regular expression flag 'g'", '/a/gig'], ['mutually exclusive', '/a/uv'],

    ["unclosed '('", '(a', 'f(a, b', 'while (a'], ["unclosed '['", '[a', 'a[b'], ["unclosed '{'", '{ a', '({ a', 'class A {', 'switch (a) {'],
    ["unexpected ']': ')' expected", '(a]'], ["unexpected ')': ']' expected", '[a)'], ["unexpected 'b': ')' expected", 'f(a b)'],
    ['an object literal has no initialized shorthand', '({ a = 1 })', 'f({ a = 1 })', '[{ a = 1 }]', '({ a = 1 }).b', '({ a = 1 }) + 1', 'a + { b = 1 }', 'for ({ a = 1 };;) ;'],
    ["duplicate '__proto__' data property", "({ __proto__: a, '__proto__': b })"],
    ["'+' without an operand", 'a +', 'a + )', 'a + if'], ["'new' without an operand", 'new'], ["'typeof' without an operand", 'typeof'], ["':' without an operand", 'a ? b :'],
    ['an expression expected', 'a =', 'a = )', '(a, ])', 'for (', '[...]', 'f(...'],
    ["the unary '-' and '**' need parentheses", '-a ** b'], ["the unary 'typeof' and '**' need parentheses", 'typeof a ** b'],
    ["'??' cannot be mixed with '||'", 'a || b ?? c'], ["'||' cannot be mixed with '??'", 'a ?? b || c'], ["'??' cannot be mixed with '&&'", 'a ?? b && c', 'a && b ?? c'],
    ["':' expected", 'a ? b', 'a ? b ; c', '({ 1 })', 'switch (a) { case b }'],
    ['arrow parameters are a name or a list in parentheses', 'a.b => c', '1 => a', 'a + b => c'], ['an arrow function stands in parentheses here', 'a + () => b', 'a || (b) => c', 'typeof () => a', 'new () => a'],
    ['is no object to read or call', 'a++.b', 'a++()', 'a++[0]', 'a--`b`'],
    ['private field cannot be accessed through super', 'class A extends B { #X; m() { super.#X } }'],
    ['a property name expected', 'a.', 'a..b', 'a?.+b'],
    ['optional chain cannot be used as a tagged template', 'a?.b`c`', 'a?.`b`'],
    ['a private name is no value', 'class A { #X; m() { #X } }', 'class A { #X; m() { 1 + #X in a } }', 'class A { #X; m() { for (#X in a) ; } }'],
    ['and its operand stand in parentheses here', 'new -a', 'new typeof a', 'class A extends -b {}'],
    ["private name '#X' cannot be deleted", 'class A { #X; m() { delete this.#X } }', 'class A { #X; m() { delete (a?.#X) } }'],
    ['`await` outside an async function', 'function f() { await a }', '() => await a'],
    ['yield outside a generator body', 'function f() { yield a }', 'yield a'],
    ["reserved word 'if' cannot be an identifier reference", 'x = if', 'var if', 'x = \\u0069f'],
    ["reserved word 'enum' cannot be an identifier reference", 'enum', '({ enum })', 'let { a: enum } = b'],
    ["'yield' cannot be used as an identifier reference in this context", 'function* f() { var yield }', 'function* f() { yield: a }'],
    ["'await' cannot be used as an identifier reference in this context", 'async function f() { var await }', 'class A { static { await } }', 'class A { static { var await } }'],
    ["field initializer cannot contain 'arguments'", 'class A { a = arguments }', 'class A { a = () => arguments }'], ["static block cannot contain 'arguments'", 'class A { static { arguments } }'],
    ['empty parentheses hold no expression', '()', '() + 1'], ['no comma ends it', '(a,)'], ['`...` spreads in a list', '(...a)', '(a, ...b) + 1'],
    ['`target` expected', 'function f() { new.a }'], ['new.target outside a function', 'new.target', '() => new.target'],
    ['an optional chain cannot be constructed', 'new a?.b()', 'new a?.()'],
    ['`super()` is called in the constructor of a class with a base', 'super()', 'class A { constructor() { super() } }', 'class A extends B { m() { super() } }', 'class A extends B { constructor() { new super() } }'],
    ['`super.x` is read in a method', 'super.a', 'function f() { super.a }', 'class A { m() { super } }', 'class A { m() { function f() { super.a } } }'],
    ['`meta` expected', 'import.a'], ['an import declaration stands at the module top level', 'a = import b'], ['`import()` cannot be constructed', 'new import(a)'],
    ['`import()` takes a specifier', 'import()', 'import(...a)', 'import(a, b, c)'],
    ["'await' cannot stand in an async function's parameters", 'async function f(a = await b) {}'], ["'yield' cannot stand in a generator's parameters", 'function* f(a = yield) {}'],
    ['a yield expression as an operand must stand in parentheses', 'function* f() { a + yield b }'],
    ['line terminator between arrow function parameters and =>', 'a\n=> b', '()\n=> b', 'async (a)\n=> b'],
    ['arrow parameters hold no `yield` and no `await`', 'async function f() { (a = await b) => c }', 'function* f() { (a = yield) => c }', 'async function f() { async (a = await b) => c }'],
    ['duplicate arrow parameter', '(a, a) => b', '(a, [a]) => b', 'async (a, { a }) => b'],
    ["'=>' expected", 'async a b'], ["'(' expected", 'function f {}', 'for a', 'while a', 'if a', 'class A { get a }', 'class A { async a }'],
    ['rest parameter must be last', 'function f(...a, b) {}', 'function f(...a,) {}'],
    ['duplicate method parameter', '({ m(a, a) {} })', 'class A { m(a, a) {} }'],
    ['getter must have no parameters', '({ get a(b) {} })'], ['setter must have exactly one parameter', '({ set a() {} })', '({ set a(b, c) {} })', '({ set a(...b) {} })'],
    ['duplicate parameter', 'function f(a, [a]) {}', 'function f(a, b, a = 1) {}'],
    ["'{' expected", 'function f() a', 'class A a', 'switch (a) b', 'try a', 'try {} catch a', 'class A { static a() b }'],
    ["a name or '(' expected", 'function 1() {}', '(function 1() {})'], ['a name expected', 'function () {}', 'class {}', 'class × {}', 'var 1', 'try {} catch () {}'],
    ["'eval' cannot be bound in strict mode", '(class eval {})', 'class A { m(eval) {} }'],
    ['a member expected', 'class A { + }', '({ + })', '({ a, , b })'], ['a private name expected', 'class A { # }', 'class A { # a }'],
    ["private name '#a' is not declared in this class", 'b.#a', 'class A { m() { this.#a } }', 'class A { #b; m() { class B { m() { this.#a } } } }'],
    ["private name '#constructor' is forbidden", 'class A { #constructor }'],
    ["duplicate private name '#X'", 'class A { #X; #X }', 'class A { get #X() {} get #X() {} }', 'class A { static get #X() {} set #X(a) {} }', 'class A { get #X() {} set #X(a) {} #X }'],
    ["static class element cannot be named 'prototype'", 'class A { static prototype() {} }', 'class A { static prototype = 1 }', "class A { static 'prototype' }"],
    ['class constructor cannot be an accessor, async function, or generator', 'class A { get constructor() {} }', 'class A { *constructor() {} }', 'class A { async constructor() {} }'],
    ['class cannot declare more than one constructor', "class A { constructor() {} 'constructor'() {} }"],
    ["class field cannot be named 'constructor'", 'class A { constructor = 1 }', "class A { 'constructor' }", 'class A { static constructor = 1 }'],
    ['class fields on the same line require a semicolon', 'class A { a b }', 'class A { a = 1 b }'],
    ["duplicate declaration 'a'", 'let a; let a', 'let a; var a', 'var a; let a', '{ function a() {} let a }', 'let a; { var a }', 'try {} catch ([a]) { var a }', 'try {} catch (a) { let a }', 'function f(a) { let a }', 'class a {} class a {}', 'switch (b) { case 1: let a; case 2: let a }', 'for (let a, a;;) ;'],
    ['invalid destructuring target: a declaration binds names', 'let [a.b] = c', 'let { a: b.c } = d', 'let [this] = a', 'function f([a()]) {}', '([a.b]) => c', '(a.b) => c', '(1) => a', '(1e999) => a'],
    ['rest element must be last', 'let [...a, b] = c', '[...a, b] = c', '[...a,] = b', '({ ...a, b } = c)', '(...a, b) => c'],
    ['the rest of an object pattern is a name', 'let { ...[a] } = b', '({ ...{ a } } = b)', 'let { ...a.b } = c'],
    ['invalid destructuring target', '({ get a() {} } = b)', '({ a() {} }) => b'],
    ['invalid assignment target', '1 = a', 'a + b = c', 'a() = b', 'a?.b = c', '[a + b] = c', '++a++', 'this = a', 'for (a() of b) ;', '({ a: b + c } = d)', '({ a() {} } = b)', '(a, b) = c', '-a = b'],
    ["'use strict' is forbidden with non-simple parameters", "function f(a = 1) { 'use strict' }", "([a]) => { 'use strict' }"],
    ['legacy escape is forbidden in strict mode', "function f() { '\\1'; 'use strict' }", "function f() { 'use strict'; '\\8' }"],
    ["'eval' cannot be bound in strict mode", "function f(eval) { 'use strict' }", "function eval() { 'use strict' }", "eval => { 'use strict' }"],
    ['duplicate parameter', "function f(a, a) { 'use strict' }"],
    ['Expected ; or a line break before this statement', 'a b', 'a 1', 'var a b', "'a' b", 'throw a b', 'a++ b'],
    ['const declaration requires a block in statement position', 'if (a) const b = 1', 'if (a) ; else const b = 1'], ['let declaration requires a block in statement position', 'while (a) let b', 'if (a) let [b] = c'],
    ['class declaration requires a block in statement position', 'if (a) class b {}'], ['async function declaration requires a block in statement position', 'do async function b() {} while (a)'],
    ['a label stands before a statement, not a const declaration', 'a: const b = 1'], ['a label stands before a statement, not a class declaration', 'a: class b {}'], ['a label stands before a statement, not a async function declaration', 'a: async function b() {}'],
    ['function declaration requires a block in statement position', 'while (a) function b() {}', 'a: function* b() {}', 'while (a) b: function c() {}'],
    ["an 'else' stands right behind its 'if'", 'if (a) {}; else b', 'else a'], ['`while` expected', 'do a; b'],
    ['return outside a function', 'return', 'class A { static { return } }'], ['`throw` and what it throws stand on one line', 'throw\na'],
    ['`case` or `default` expected', 'switch (a) { b }'], ['switch cannot contain multiple default clauses', 'switch (a) { default: default: }'],
    ['`catch` or `finally` expected', 'try {}', 'try {} a'],
    ["duplicate label 'a'", 'a: a: b', 'a: { a: b }'], ["break to a label 'b' that no statement around it has", 'a: { break b }', 'b: { function f() { break b } }'], ["continue to a label 'b' that no statement around it has", 'while (a) continue b'],
    ["continue to the label 'a', which stands before no loop", 'a: { while (b) continue a }'], ['break outside loop or switch', 'break', 'a: { break }'], ['continue outside loop', 'continue', 'switch (a) { case b: continue }'],
    ['using declaration requires an initialized identifier binding', '{ using a }', '{ using a = b, c }', '{ using a = b, { c } = d }'],
    ['const declaration requires an initializer', 'const a', 'for (const a;;) ;', 'const a = 1, b'], ['destructuring declaration requires an initializer', 'let [a]', 'var { a }', 'for (let [a];;) ;'],
    ['a using declaration in a clause of a `switch` stands in a block', 'switch (a) { case b: using c = d }'],
    ['`await` stands in an async function or at the top of a module', 'function f() { for await (a of b) ; }', 'function f() { await using a = b }'],
    ['`for await` takes a target or one uninitialized binding, then `of`', 'async function f() { for await (a in b) ; }', 'async function f() { for await (;;) ; }'],
    ['a using declaration is not one of a for-in head', 'for (using a in b) ;'],
    ['for-in/of lexical declaration must have one uninitialized binding', 'for (let a, b of c) ;', 'for (let a = 1 of b) ;', 'for (let a = 1 in b) ;', 'for (var [a] = 1 in b) ;', 'for (var a, b in c) ;', 'for (var a = 1 of b) ;'],
    ["for-of assignment target cannot be the bare identifier 'async'", 'for (async of a) ;'],
    ['for-of iteration expression cannot be an unparenthesized comma expression', 'for (a of b, c) ;', 'for (let a of b, c) ;'],
    ['one of the two semicolons of a `for` header expected', 'for (a) ;', 'for (a; b) ;', 'for (let a) ;'],
    ['import declaration must be at module top level', "{ import 'a' }", "if (a) import 'b'"], ['export declaration must be at module top level', '{ export {} }', 'function f() { export default a }'],
    ['a statement expected', '}', 'a }', 'a; }'],
  ],
  // valid in a script; refused in a module, behind a `'use strict'`, and of a source with an export
  strict: [
    ["'a' is a name, which strict code cannot delete", 'delete a', 'delete (a)'], ["'undefined' is a name, which strict code cannot delete", 'delete undefined'],
    ['yield outside a generator body: strict code has no name of it', 'yield', '(yield)'], ["'yield' cannot be used as an identifier reference in strict mode", 'var yield', 'yield: a'],
    ["cannot be used as an identifier reference in strict mode", 'interface', '(let)', 'var static', '({ package })', 'let { a: private } = b', 'function f(public) {}'],
    ["'eval' cannot be bound in strict mode", '(function eval() {})', 'var eval', 'function eval() {}', 'function f(eval) {}', '(eval) => a', 'try {} catch (eval) {}'], ["'arguments' cannot be bound in strict mode", 'let arguments', '([arguments]) => a'],
    ["cannot assign to 'eval' in strict mode", 'eval = 1', '[eval] = a', '({ a: eval } = b)'], ["cannot assign to 'arguments' in strict mode", 'arguments++', '--arguments', 'arguments += 1', 'for (arguments of a) ;'],
    ['duplicate parameter', 'function f(a, a) {}', '(function (a, b, a) {})'],
    ["duplicate declaration 'a'", '{ function a() {} function a() {} }', 'switch (b) { case 1: function a() {} case 2: function a() {} }'],
    ['function declaration requires a block in statement position: a label', 'a: function b() {}', 'a: b: function c() {}'],
    ["'with' is forbidden in strict mode", 'with (a) b'],
    ['for-in/of lexical declaration must have one uninitialized binding', 'for (var a = 1 in b) ;'],
  ],
  // and refused of a module alone: what stands at its top, a name `await`, and in jz's goal a number or an escape read before the export
  module: [
    ["duplicate declaration 'a'", 'var a; function a() {}', 'function a() {} var a'],
    ["'await' is no name in a module", 'function f() { return await }', 'function f() { var await }', 'await: a', '(function await() {})'],
  ],
  octal: [
    ['strict code has no octal number or escape with a leading zero: the source is a module', '01', '08.5', "a = '\\1'", '"\\8"'],
  ],
  // of imports and exports
  linked: [
    ["duplicate export 'a'", 'export let a; export { a }', "export { a } from 'b'; export { c as a } from 'd'"], ["duplicate export 'default'", 'export default 1; export default 2', "export default 1; export { a as default } from 'b'"],
    ['`as` expected', "import * a from 'b'", "import { 'a' } from 'b'"], ['`from` expected', "import a 'b'", "import { a } 'b'", "export * 'b'"],
    ['the name of an export holds no half of a surrogate pair', "let a; export { a as '\\ud800' }", "import { '\\udc00' as a } from 'b'"],
    ["a module's specifier expected", 'import a from b', "import a from `b`"], ["a name, '*' or '{' expected", 'import 1', "import a, 1 from 'b'"],
    ['a string names a binding of another module: `from` is missing', "export { 'a' }", "export { 'a' as b }"],
    ["export 'a' has no local binding", 'export { a }', '{ let a } export { a }'], ["reserved word 'if' cannot be an identifier reference", 'export { if }', "import { if } from 'a'"],
    ['a declaration, `default`, `*` or `{` expected', 'export a', 'export 1', 'export if (a) b'], ["duplicate declaration 'a'", "import a from 'b'; let a", "import { a, b as a } from 'c'"],
    ["'eval' cannot be bound in strict mode", "import eval from 'a'", "import { a as eval } from 'b'"], ['a name expected', "import { a as 1 } from 'c'", "export { a as } from 'b'"], ['invalid assignment target', 'import.meta = a'],
  ],
  // of a script
  script: [
    ['import/export declarations require sourceType: module', "import 'a'", 'export {}'], ['import.meta requires sourceType: module', 'import.meta'],
    ['using declaration is not allowed at Script top level', 'using a = b'], ['`await` outside an async function', 'await a'], ['`await` stands in an async function or at the top of a module', 'for await (a of b) ;', 'await using a = b'],
    ["'let' cannot be a lexical binding", 'let let = 1', 'const let = 1', 'for (let let of a) ;'], ["for-of assignment target cannot start with 'let'", 'for (let.a of b) ;'],
  ],
  valid: [
    ['import attributes', "import a from 'b' with { type: 'json' }", "export * from 'b' with {}"],
    ["'undefined' is a value's name", 'let undefined = 1', 'var undefined = 1', 'function undefined() {}', '(class undefined {})', 'try {} catch (undefined) {}', 'for (let undefined of a) ;', "import undefined from 'a'"],
    ["'NaN' is a value's name", 'const NaN = 1', 'let { NaN } = a', 'var NaN', 'function f(NaN) { var NaN }'], ['invalid assignment target', 'undefined = 1', 'a = undefined = 1', 'NaN++', '[Infinity] = a', '[undefined = 1] = a'],
    ["'undefined' is a parameter of an arrow function", '(undefined, a = undefined) => a', '(undefined, a = () => undefined) => a'],
    ['function declaration requires a block in statement position', 'if (a) function b() {}'],
  ],
}
test('grammar: each refusal, by the least program that earns it', () => {
  const found = []
  let asked = 0
  const said = (goal, src) => { try { program(src, goal, 0); return '' } catch (e) { return e.message.split('\n')[0] } }
  const ask = (goal, src, wanted) => {
    const what = said(goal, src), other = what && wrong(src, goal)
    asked++
    if (!what.includes(wanted)) found.push(told(goal, src, `${what || 'taken'} | ${wanted}`))
    else if (other) found.push(told(goal, src, `a valid program ${other}`))
  }
  const takes = (goal, src) => { const what = said(goal, src); if (what) found.push(told(goal, src, `refused: ${what}`)) }
  const each = (rows, visit) => { for (const [wanted, ...sources] of rows) for (const src of sources) visit(src, wanted) }
  each(REFUSED.any, (src, wanted) => { for (const goal of ['script', 'module', 'jz']) ask(goal, src, wanted) })
  each(REFUSED.strict, (src, wanted) => {
    takes('script', src)
    takes('jz', src)
    ask('module', src, wanted)
    ask('script', `'use strict'; ${src}`, wanted)
    ask('jz', `${src}\nexport {}`, wanted)
    ask('jz', `export {}\n${src}`, wanted)
  })
  each(REFUSED.module, (src, wanted) => { takes('script', src); takes('jz', src); ask('module', src, wanted); ask('jz', `${src}\nexport {}`, wanted) })
  each(REFUSED.octal, (src, wanted) => { takes('script', src); takes('jz', src); ask('jz', `${src}\nexport {}`, wanted) })
  each(REFUSED.linked, (src, wanted) => { ask('module', src, wanted); ask('jz', src, wanted) })
  each(REFUSED.script, (src, wanted) => ask('script', src, wanted))
  each(REFUSED.valid, (src, wanted) => {
    ask('jz', src, wanted)
    if (!GOALS.jz.some(goal => theirs(src, goal))) found.push(told('jz', src, 'an invalid program'))
  })
  is(found, [], `${found.length} of ${asked}`)
})

test('grammar: the sources of the repository', () => {
  const found = []
  let asked = 0
  const walk = (dir) => {
    for (const f of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const path = `${dir}/${f.name}`
      if (f.isDirectory()) { if (!/^(node_modules|dist|test262|web)$/.test(f.name)) walk(path) }
      else if (/\.m?js$/.test(f.name)) {
        const src = readFileSync(join(ROOT, path), 'utf8').replace(/^#!.*/, ''), what = wrong(src, 'jz')
        asked++
        if (what) found.push(`${path}: ${what.slice(0, 200)}`)
      }
    }
  }
  for (const dir of ['src', 'module', 'jzify', 'scripts', 'test', 'bench', 'examples', 'assets']) walk(dir)
  is(found, [], `${asked} files`)
})
