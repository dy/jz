// One loop form (src/normalize.js): a counted loop reaches every reader as
// `for (…; i < n; ++i)` however it was written, and each rewrite answers what
// the source does. The rewrites over prepared trees first, then programs on
// the edges of each rewrite against Node, at this leg's levels.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, ownedLevels } from './_matrix.js'
import { oracle, jz, wat, funcWat } from './util.js'
import { normalize, numberNames } from '../src/normalize.js'

const lit = (v) => [null, v]
const show = (n) => JSON.stringify(n, (k, v) => v === undefined ? null : v)
// A prepared function body: `let i = 0` and the loop, its names read by syntax.
const fn = (...stmts) => ['{}', [';', ['let', ['=', 'i', lit(0)]], ...stmts]]
const norm = (body, valueOf) => { const { isNumber, valueOf: own } = numberNames(body); return normalize(body, isNumber, x => own(x) ?? valueOf?.(x) ?? null) }
const loopOf = (body) => norm(body)[1][2]

test('normalize: a Number is one by syntax, never NaN', () => {
  const { isNumber, valueOf } = numberNames([';',
    ['let', ['=', 'i', lit(0)], ['=', 'one', lit(1)], ['=', 's', lit(0)], ['=', 't', ['str', 'a']], ['=', 'c', lit(0)]],
    ['let', 'v'],
    ['++', 'i'], ['=', 'i', ['+', lit(2), 'i']], ['+=', 'i', 'one'],
    ['=', 's', ['+', 's', 'x']], ['+=', 't', lit(1)], ['=', 'v', lit(1)],
    ['=>', 'y', ['{}', [';', ['++', 'c']]]]])
  ok(isNumber('i') && isNumber('one'), 'stepped by literals and constants from a literal')
  is(valueOf('one'), 1, 'a name never written is a constant')
  is(valueOf('i'), null, 'a counter is no constant')
  for (const x of ['s', 't', 'v', 'c', 'x']) ok(!isNumber(x), `${x}: a sum of another name, a string, a declaration without a value, a closure's write, a parameter`)
})

test('normalize: each step of a Number is its normal step, as a statement or a loop step', () => {
  const steps = [
    [['+=', 'i', lit(1)], ['++', 'i']], [['-=', 'i', lit(-1)], ['++', 'i']], [['=', 'i', ['+', 'i', lit(1)]], ['++', 'i']],
    [['=', 'i', ['+', lit(1), 'i']], ['++', 'i']], [['=', 'i', ['-', 'i', lit(-1)]], ['++', 'i']], [['-=', 'i', lit(1)], ['--', 'i']],
    [['=', 'i', ['+', 'i', lit(3)]], ['+=', 'i', lit(3)]], [['-=', 'i', lit(-3)], ['+=', 'i', lit(3)]], [['=', 'i', ['-', 'i', lit(2)]], ['-=', 'i', lit(2)]],
    [['+=', 'i', lit(-0.5)], ['-=', 'i', lit(0.5)]],
    // (a wrap is another step; a step of zero keeps its sign rule)
    [['=', 'i', ['|', ['+', 'i', lit(1)], lit(0)]], null], [['+=', 'i', lit(0)], null],
  ]
  for (const [s, want] of steps) {
    is(show(norm(fn(s))[1][2]), show(want ?? s), `${show(s)} as a statement`)
    is(show(loopOf(fn(['for', null, ['<', 'i', 'n'], s, [';']]))[3]), show(want ?? s), `${show(s)} as a step`)
  }
  is(show(loopOf(fn(['for', null, ['<', 'i', 'n'], [',', ['postfix', ['++', 'k']], ['=', 'i', ['+', 'i', lit(1)]]], [';']]))[3]),
    show([',', ['++', 'k'], ['++', 'i']]), 'each part of a comma step, a postfix its update')
  const str = ['{}', [';', ['let', ['=', 'i', ['str', '1']]], ['+=', 'i', lit(1)]]]
  is(show(norm(str)[1][2]), show(['+=', 'i', lit(1)]), 'a string concatenates: no step')
})

// The arithmetic an assignment compounds, and the operators left as written: the word operations,
// which prepare writes out, a power and a remainder.
const OWN = ['+', '-', '*', '/'], WORD = ['&', '|', '^', '<<', '>>', '>>>']

test('normalize: a binding written from its own value first is the compound write, whatever it holds', () => {
  // (t a string, v declared without a value, x a parameter: none a Number by syntax)
  const body = (s) => ['{}', [';', ['let', ['=', 't', ['str', 'a']]], ['let', 'v'], s]]
  for (const op of OWN) for (const x of ['t', 'v', 'x'])
    is(show(norm(body(['=', x, [op, x, 'y']]))[1][3]), show([op + '=', x, 'y']), `${x} = ${x} ${op} y`)
  // (a Number's too, by a value no constant holds)
  for (const op of OWN) is(show(norm(fn(['=', 'i', [op, 'i', 'y']]))[1][2]), show([op + '=', 'i', 'y']), `i = i ${op} y, i a Number`)
  const kept = [
    ['=', 't', ['+', 'y', 't']],            // the other operand first: a string joins in the order written
    ['=', 't', ['+', ['+', 't', 'y'], 'z']], // (t + y) + z is no t + (y + z)
    ['=', 't', ['&&', 't', 'y']], ['=', 't', ['||', 't', 'y']], ['=', 't', ['??', 't', 'y']],
    ['=', 't', ['+', 'u', 'y']], ['=', ['.', 'o', 't'], ['+', ['.', 'o', 't'], 'y']],
    // (a word operation written out is the form prepare gives its compound)
    ...WORD.map(op => ['=', 't', [op, 't', 'y']]), ['=', 't', ['**', 't', 'y']], ['=', 't', ['%', 't', 'y']],
  ]
  for (const s of kept) is(show(norm(body(s))[1][3]), show(s), `${show(s)} stays`)
  is(show(norm(body([',', ['=', 't', ['+', 't', 'y']], ['postfix', ['++', 'k']]]))[1][3]),
    show([',', ['+=', 't', 'y'], ['++', 'k']]), 'each part of a comma statement')
  is(show(norm(body(['if', 'c', ['=', 't', ['+', 't', 'y']], ['=', 'v', ['*', 'v', 'y']]]))[1][3]),
    show(['if', 'c', ['+=', 't', 'y'], ['*=', 'v', 'y']]), 'the arms of an if')
})

test('normalize: a step and at once the binding\'s remainder by a number is the remainder of the sum', () => {
  // (t a string, x a parameter, i a Number by syntax; N a constant the reading names)
  const body = (...s) => ['{}', [';', ['let', ['=', 't', ['str', 'a']]], ['let', ['=', 'i', lit(0)]], ...s]]
  const out = (b, valueOf) => show(norm(b, valueOf)[1].slice(3))
  const wrap = (x, sum, m) => show([['=', x, ['%', sum, m]]])
  for (const x of ['t', 'x', 'i']) {
    is(out(body(['+=', x, 'y'], ['%=', x, lit(8)])), wrap(x, ['+', x, 'y'], lit(8)), `${x} += y; ${x} %= 8`)
    is(out(body(['-=', x, 'y'], ['=', x, ['%', x, lit(8)]])), wrap(x, ['-', x, 'y'], lit(8)), `${x} -= y; ${x} = ${x} % 8`)
    is(out(body(['=', x, ['+', x, 'y']], ['%=', x, lit(1)])), wrap(x, ['+', x, 'y'], lit(1)), `${x} = ${x} + y; ${x} %= 1`)
  }
  // a Number's step by one is `++i`: its sum is read back
  is(out(body(['+=', 'i', lit(1)], ['%=', 'i', lit(8)])), wrap('i', ['+', 'i', lit(1)], lit(8)), 'i += 1; i %= 8')
  is(out(body(['=', 'i', ['-', 'i', lit(1)]], ['%=', 'i', lit(8)])), wrap('i', ['-', 'i', lit(1)], lit(8)), 'i = i - 1; i %= 8')
  // a divisor that is a constant's name, or a Number's
  is(out(body(['+=', 't', 'y'], ['%=', 't', 'N']), x => x === 'N' ? 64 : null), wrap('t', ['+', 't', 'y'], 'N'), 'by a constant')
  is(out(body(['+=', 't', 'y'], ['%=', 't', 'i'])), wrap('t', ['+', 't', 'y'], 'i'), 'by a Number')
  const kept = [
    [['+=', 't', 'y'], ['%=', 't', 'y']],                       // a divisor of a kind the run alone knows may convert by a call
    [['+=', 'i', 'y'], ['%=', 'i', 'i']],                       // the binding itself: the remainder reads what the step wrote
    [['+=', 't', 'y'], ['%=', 't', ['()', 'g']]],               // a divisor that calls
    [['+=', 't', 'y'], ['=', 'u', lit(1)], ['%=', 't', lit(8)]], // a statement between
    [['++', 't'], ['%=', 't', lit(8)]],                         // a string's `++` converts: no sum of a string and one
    [['*=', 't', 'y'], ['%=', 't', lit(8)]],                    // a product is no step
    [['+=', 't', 'y'], ['%=', 'u', lit(8)]],                    // another binding's remainder
    [['+=', 't', 'y'], ['=', 't', ['%', 'u', lit(8)]]],
  ]
  for (const pair of kept) is(out(body(...pair)), show(pair), `${show(pair)} stays`)
})

// The wrap in three spellings is one function, and its far arm calls nothing: the binding stays below
// its divisor, so the sum is below 2^53 and the remainder's exact form past it (`__rem`) is not asked
// (a call in the loop, taken or not, spills the loop's floats around it on x64: the statement pair
// `ph += 3.7; ph = ph % 4096` read 2.09 ns a round against 1.18 on a Xeon 8370C).
test('normalize: a wrap is one function however its step and remainder are written', () => {
  const src = (st) => `export function f(n) { let ph = 0, s = 0; for (let i = 0; i < n; i++) { s += ph; ${st} } return s }`
  const FORMS = [
    ['ph = (ph + 3.7) % 4096', 'ph += 3.7; ph %= 4096', 'ph += 3.7; ph = ph % 4096', 'ph = ph + 3.7; ph %= 4096'],
    ['ph = (ph + 0.3) % 1', 'ph += 0.3; ph %= 1', 'ph += 0.3; ph = ph % 1'],
    ['ph = (ph - 0.3) % 1', 'ph -= 0.3; ph %= 1'],
  ]
  for (const optimize of levels(0, 2, 'speed')) for (const [one, ...others] of FORMS) {
    const fused = funcWat(wat(src(one), { optimize }), 'f')
    for (const st of others) ok(funcWat(wat(src(st), { optimize }), 'f') === fused, `\`${st}\` as \`${one}\` at ${optimize}`)
    ok(!fused.includes('call $__rem'), `\`${one}\` calls no remainder at ${optimize}`)
    const host = oracle(src(one)).f
    for (const st of [one, ...others]) { const f = jz(src(st), { optimize }).exports.f; for (const n of [0, 1, 7, 2000]) is(f(n), host(n), `${st} over ${n} rounds at ${optimize}`) }
  }
})

test('normalize: the two spellings of a binding\'s own write compile to one module', () => {
  // A string, a value the run alone knows (a field of a parameter), a Number and a module's
  // binding, each written from its own value in a loop: `x = x op v` beside `x op= v`.
  const KINDS = {
    string: ['let s = ""', 's', 'w[i & 1]', ['+']],
    unknown: ['let s = p.v; if (s == null) s = 0', 's', 'a[i]', [...OWN, ...WORD, '**']],
    number: ['let s = 1.5', 's', 'a[i]', [...OWN, ...WORD, '**']],
    module: ['', 'G', 'a[i]', [...OWN, ...WORD, '**']],
    // (a divisor that is a literal: the reciprocal's form in both)
    halved: ['let s = 1e300', 's', '2', ['/']],
    integer: ['let s = n | 0', 's', '3', ['/', '*', '-']],
  }
  for (const [kind, [decl, x, v, ops]] of Object.entries(KINDS)) for (const op of ops) {
    const src = (st) => `let G = 1; const w = ["ab", "c"]
      const f = (a, n, p) => { ${decl}; for (let i = 0; i < n; i++) ${st}; return ${x} }
      export const run = (n) => { const a = new Float64Array(64); for (let i = 0; i < 64; i++) a[i] = i * 0.5 + 1; return f(a, n, { v: 2.5 }) }`
    const compound = src(`${x} ${op}= ${v}`), plain = src(`${x} = ${x} ${op} ${v}`)
    for (const optimize of levels(0, 2, 'speed'))
      ok(wat(plain, { optimize }) === wat(compound, { optimize }), `${kind} ${op}: \`${x} = ${x} ${op} ${v}\` as \`${x} ${op}= ${v}\` at ${optimize}`)
  }
})

// A compound's value is its binary operation's, written back: one emitter. A counter that may hold
// a missing value (a jump read from the program) steps from its number, with no NaN guard of the
// step's own, which the compound's emitter added (`pc += 1` three at level 0, one written out).
test('normalize: a compound write of a binding that may hold a missing value is the operation written back', () => {
  const src = (st) => `export function f(n) {
    const prog = [1, 3, 0, 2, 5, 4, 9, 9]
    let pc = 0, s = 0
    for (let k = 0; k < n; k++) { const op = prog[pc]; ${st}; if (op === 1) pc = prog[pc]; else if (op === 9) pc = 0; s += op }
    return s
  }`
  for (const optimize of levels(0, 2, 'speed')) {
    const own = (st) => funcWat(wat(src(st), { optimize }), 'f')
    for (const [plain, compound] of [['pc = pc + 1', 'pc += 1'], ['pc = pc - 1', 'pc -= 1'], ['pc = pc * 2', 'pc *= 2']])
      ok(own(plain) === own(compound), `\`${plain}\` as \`${compound}\` at ${optimize}`)
    if (optimize === 0) is((own('pc += 1').match(/f64\.ne\b/g) || []).length, 0, 'the step has no NaN guard: a missing value is told by its bits')
    for (const st of ['pc += 1', 'pc++', 'pc -= 1', 'pc--', 'pc *= 2']) {
      const host = oracle(src(st)).f, f = jz(src(st), { optimize }).exports.f
      for (const n of [0, 1, 2, 5, 9, 40]) is(f(n), host(n), `${st} over ${n} rounds at ${optimize}`)
    }
  }
})

test('normalize: a test with the counter on the right is mirrored, where nothing else could be the counter', () => {
  const t = (c) => show(loopOf(fn(['for', null, c, ['++', 'i'], [';']]))[2])
  is(t(['>', 'n', 'i']), show(['<', 'i', 'n']), 'n > i')
  is(t(['>=', ['.', 'a', 'length'], 'i']), show(['<=', 'i', ['.', 'a', 'length']]), 'a.length >= i')
  is(t(['<', lit(9), 'i']), show(['>', 'i', lit(9)]), '9 < i')
  is(t(['&&', ['>', 'n', 'i'], 'ok']), show(['&&', ['<', 'i', 'n'], 'ok']), 'a conjunct')
  is(t(['>', ['=', 'i', lit(5)], 'i']), show(['>', ['=', 'i', lit(5)], 'i']), 'a left side that writes the counter: the reads would swap')
})

test('normalize: a leading break is the test; a negation goes where neither side can be NaN', () => {
  const brk = (c, valueOf) => norm(fn(['while', ['bool', 1], [';', ['if', c, ['break']], ['++', 'i']]]), valueOf)[1][2]
  is(show(brk(['>=', 'i', 'n'])), show(['while', ['!', ['>=', 'i', 'n']], [';', ['++', 'i']]]), 'a parameter bound may be NaN: the negation stays')
  is(show(brk(['>=', 'i', 'N'], x => x === 'N' ? 64 : null)), show(['while', ['<', 'i', 'N'], [';', ['++', 'i']]]), 'a constant bound')
  is(show(brk(['>=', 'i', lit(NaN)])[1]), show(['!', ['>=', 'i', lit(NaN)]]), 'a NaN literal')
  is(show(brk(['!', 'done'])[1]), show('done'), '`!!c` is c in a test')
  const labeled = norm(fn(['while', ['bool', 1], [';', ['if', 'c', ['break', 'out']], ['++', 'i']]]))[1][2]
  is(labeled[1][0], 'bool', 'a break of another loop is no test of this one')
  is(show(loopOf(fn(['for', null, null, ['++', 'i'], [';', ['if', ['>=', 'i', lit(8)], ['break']], 'x']]))),
    show(['for', null, ['<', 'i', lit(8)], ['++', 'i'], [';', 'x']]), 'for (;;)')
})

test('normalize: an integer counted up by one toward a constant tests `i < B`', () => {
  const t = (init, c, step = ['++', 'i'], body = [';', 'x'], valueOf = x => x === 'N' ? 8 : null) =>
    show(norm(['{}', [';', ['for', init, c, step, body]]], valueOf)[1][1][2])
  const from = (v) => ['let', ['=', 'i', lit(v)]]
  is(t(from(0), ['<=', 'i', ['-', 'N', lit(1)]]), show(['<', 'i', lit(8)]), 'i <= N - 1: an integer below the bound one up')
  is(t(from(0), ['<=', 'i', lit(2.5)]), show(['<', 'i', lit(3)]), 'i <= 2.5: below the next integer')
  is(t(from(-3), ['!==', 'i', 'N']), show(['<', 'i', 'N']), 'i !== N from below')
  for (const [why, init, c, step, body] of [
    ['a start past the bound never meets it', from(9), ['!==', 'i', 'N']],
    ['a fractional bound is never met', from(0), ['!==', 'i', lit(4.5)]],
    ['a fractional start', from(0.5), ['<=', 'i', 'N']],
    ['a step of two', from(0), ['!==', 'i', 'N'], ['+=', 'i', lit(2)]],
    ['a body that writes the counter', from(0), ['!==', 'i', 'N'], ['++', 'i'], [';', ['=', 'i', lit(3)]]],
    ['a bound no constant holds', from(0), ['<=', 'i', 'n']],
  ]) is(t(init, c, step, body), show(c), why)
})

test('normalize: a do-while is a while where its test holds on entry, else a flag loop', () => {
  const N = (v) => (x) => x === 'N' ? v : null, body = () => [';', 'x', ['++', 'i']]
  const guarded = norm(fn(['if', ['<', 'i', 'n'], ['do', body(), ['<', 'i', 'n']]]))
  is(show(guarded[1][2]), show(['while', ['<', 'i', 'n'], body()]), 'the whole of `if (c)`, the same test')
  const entry = norm(fn(['do', body(), ['<', 'i', 'N']]), N(4))
  is(show(entry[1][2]), show(['while', ['<', 'i', 'N'], body()]), 'true over the literal declared before it')
  const labeled = norm(fn(['label', 'L', ['do', body(), ['<', 'i', 'N']]]), N(4))
  is(show(labeled[1][2]), show(['label', 'L', ['while', ['<', 'i', 'N'], body()]]), 'under its label: a continue of it reaches the test of either')
  const later = norm(fn(['do', body(), ['<', 'i', 'N']]), N(0))[1][2], F = later[1]?.[1]?.[1]
  is(show(later), show([';', ['let', ['=', F, lit(true)]], ['while', ['||', F, ['<', 'i', 'N']], ['{}', [';', ['=', F, lit(false)], body()]]]]), 'false on entry: the body runs once, then the test')
  const other = norm(fn(['if', ['<', 'i', 'm'], ['do', 'x', ['<', 'i', 'n']]]))
  is(other[1][2][2][0], ';', 'another test: the guard stays')
  const written = norm(['{}', [';', ['let', ['=', 'i', lit(0)], ['=', 'j', [',', ['=', 'i', 'v'], lit(0)]]], ['do', body(), ['<', 'i', 'N']]]], N(4))
  is(written[1][2][0], ';', 'a declaration after the literal may write it: no value on entry')
})

test('normalize: a test that steps its counter down is the counted `for`', () => {
  const B = () => [';', 'x'], post = ['postfix', ['--', 'i']], pre = ['--', 'i']
  const from = (start, loop, ...more) => norm(['{}', [';', ['let', ['=', 'i', start], ...more], loop]])[1]
  const down = (start, test, ...more) => { const [, decl, loop] = from(lit(start), ['while', test, B()], ...more); return [show(decl[1][2]), show(loop)] }
  const forOf = (first, test) => [show(lit(first)), show(['for', null, test, ['--', 'i'], B()])]
  // the test read the counter before a postfix step, one above where the step left it
  is(down(8, ['>', post, lit(0)]), forOf(7, ['>=', 'i', lit(0)]), 'i-- > 0')
  is(down(8, ['>=', post, lit(2)]), forOf(7, ['>=', 'i', lit(1)]), 'i-- >= 2')
  is(down(8, post), forOf(7, ['>=', 'i', lit(0)]), 'i--, read for truth')
  is(down(8, ['!==', post, lit(3)]), forOf(7, ['>=', 'i', lit(3)]), 'i-- !== 3, met from above')
  is(down(8, ['<', lit(0), post]), forOf(7, ['>=', 'i', lit(0)]), '0 < i--')
  is(down(8, ['>', pre, lit(0)]), forOf(7, ['>', 'i', lit(0)]), '--i > 0')
  is(down(8, ['>=', pre, lit(0)]), forOf(7, ['>=', 'i', lit(0)]), '--i >= 0')
  is(down(8, pre), forOf(7, ['>', 'i', lit(0)]), '--i, read for truth')
  is(down(-3, ['>', post, lit(-6)]), forOf(-4, ['>=', 'i', lit(-6)]), 'below zero')
  is(down(0, post), forOf(-1, ['>=', 'i', lit(0)]), 'from zero: no trip')
  is(down(8, post, ['=', 's', lit(0)]), forOf(7, ['>=', 'i', lit(0)]), 'a declaration after the counter that does not name it')
  // a `for` with no step, the counter its own or the statement's before it; under a label
  const own = norm(['{}', [';', 'y', ['for', ['let', ['=', 'i', lit(8)]], post, null, B()]]])[1][2]
  is(show(own), show(['for', ['let', ['=', 'i', lit(7)]], ['>=', 'i', lit(0)], ['--', 'i'], B()]), 'for (let i = 8; i--;)')
  const alone = norm(['{}', ['if', 'c', ['for', ['let', ['=', 'i', lit(8)]], post, null, B()]]])[1][2]
  is(show(alone[3]), show(['--', 'i']), 'wherever the `for` stands')
  is(show(from(lit(8), ['for', null, ['>', post, lit(0)], null, B()])[2]), forOf(7, ['>=', 'i', lit(0)])[1], 'for (; i-- > 0;)')
  is(show(from(lit(8), ['label', 'L', ['while', post, B()]])[2]), show(['label', 'L', ['for', null, ['>=', 'i', lit(0)], ['--', 'i'], B()]]), 'under its label')
  // left as written: the equivalence is of integers the test alone steps
  const kept = (name, start, loop, ...more) => { const [, decl, out] = from(start, loop, ...more); ok(out[0] !== 'for' || out[3] == null || loop[0] === 'for' && loop[3] != null, `${name}: the loop`); is(show(decl[1][2]), show(start), `${name}: the start`) }
  kept('a start that is no integer', lit(2.5), ['while', ['>', post, lit(0)], B()])
  kept('a constant that is none', lit(8), ['while', ['>', post, lit(0.5)], B()])
  kept('an inequality never met', lit(2), ['while', ['!==', post, lit(5)], B()])
  kept('read for truth from below zero', lit(-2), ['while', post, B()])
  kept('--i read for truth from zero', lit(0), ['while', pre, B()])
  kept('a body that writes the counter', lit(8), ['while', post, [';', ['=', 'i', 'x']]])
  // (a Number still, and no integer after it: the two tests part)
  kept('a body that steps the counter by a fraction', lit(8), ['while', ['>', post, lit(0)], [';', ['-=', 'i', lit(0.5)]]])
  kept('a declaration after it that reads it', lit(8), ['while', post, B()], ['=', 'j', 'i'])
  kept('a step up', lit(0), ['while', ['<', ['postfix', ['++', 'i']], lit(8)], B()])
  kept('a step up tested as one down is', lit(-8), ['while', ['>', ['postfix', ['++', 'i']], lit(-20)], B()])
  kept('a step up read for truth', lit(-8), ['while', ['++', 'i'], B()])
  kept('a `for` with a step', lit(8), ['for', null, post, ['++', 's'], B()])
  const stepped = norm(['{}', [';', 'y', ['for', ['let', ['=', 'i', lit(8)]], post, ['++', 's'], B()]]])[1][2]
  is([show(stepped[1][1][2]), show(stepped[3])], [show(lit(8)), show(['++', 's'])], 'a `for` with its own declaration and a step')
  // (a step down under a test that is no countdown's: it holds below its constant, or at one value)
  kept('a step down tested from below', lit(3), ['while', ['<', post, lit(5)], B()])
  kept('a step down tested at or below', lit(3), ['while', ['<=', pre, lit(5)], B()])
  kept('a step down tested for one value', lit(3), ['while', ['===', post, lit(3)], B()])
  kept('a start no constant holds', 'n', ['while', post, B()])
  kept('a word of a name no Number by syntax', ['|', 'n', lit(0)], ['while', ['>', post, lit(0)], B()])
  // the declaration back along the statements, none between naming the counter: they cannot tell its start
  const apart = norm(['{}', [';', ['let', ['=', 'i', lit(8)]], ['let', ['=', 's', lit(0)]], ['()', 'y', 's'], ['while', post, B()]]])[1]
  is([show(apart[1][1][2]), show(apart[4])], forOf(7, ['>=', 'i', lit(0)]), 'statements between that do not name it')
  for (const [name, between] of [['reads it', ['=', 's', 'i']], ['declares another from it', ['let', ['=', 'j', 'i']]], ['holds a closure that reads it', ['let', ['=', 'g', ['=>', 'q', 'i']]]]]) {
    const named = norm(['{}', [';', ['let', ['=', 'i', lit(8)]], ['let', ['=', 's', lit(0)]], between, 'y', ['while', post, B()]]])[1]
    is([named[5][0], show(named[1][1][2])], ['while', show(lit(8))], `a statement between that ${name}`)
  }
  const outer = norm(['{}', [';', ['let', ['=', 'i', lit(8)]], ['{}', [';', 'y', ['while', post, B()]]]]])[1]
  is([outer[2][1][2][0], show(outer[1][1][2])], ['while', show(lit(8))], 'a declaration of another block')
  const told = norm(['{}', [';', ['let', ['=', 'i', lit(8)]], ['while', post, [';', ['=>', 'q', ['--', 'i']]]]]])[1]
  is(told[2][0], 'while', 'a closure that steps the counter')
})

test('normalize: once kinds are known, a stepped test from a length or a word is the counted `for`', () => {
  const src = (loop) => `const a = new Float64Array(64)
export let f = (n) => { let s = 0; ${loop} s += a[i]; return s }`
  for (const optimize of ownedLevels(2, 'speed')) for (const [canon, spellings] of [
    ['let i = a.length - 1; for (; i >= 0; --i)', ['let i = a.length; while (i--)', 'let i = a.length; while (i-- > 0)', 'let i = a.length; while (0 < i--)', 'let i = a.length; for (; i--;)']],
    ['for (let i = a.length - 1; i >= 0; --i)', ['for (let i = a.length; i--;)', 'for (let i = a.length; i-- > 0;)']],
    ['let i = (n | 0) - 1; for (; i >= 0; --i)', ['let i = n | 0; while (i-- > 0)']],
    ['let i = (n >>> 1) - 1; for (; i >= 0; --i)', ['let i = n >>> 1; while (i--)', 'let i = n >>> 1; while (i-- > 0)']],
    ['let i = (n >> 1) - 1; for (; i > 2; --i)', ['let i = n >> 1; while (--i > 2)']],
  ]) {
    const want = wat(src(canon), { optimize })
    for (const s of spellings) ok(wat(src(s), { optimize }) === want, `${s} compiles as ${canon} at ${optimize}`)
  }
  // (read for truth a word may start below zero and never meet it: the loop stays as written)
  const signed = wat(src('let i = n | 0; while (i--)'), { optimize: 2 })
  ok(signed !== wat(src('let i = (n | 0) - 1; for (; i >= 0; --i)'), { optimize: 2 }), 'a signed word read for truth is no counted loop')
})

test('normalize: once kinds are known, a counter declared from a parameter is in the one form too', () => {
  const src = (loop) => `const a = new Float64Array(64)\nexport let f = (k, n, d) => { let s = 0; ${loop} s += a[i]; return s }`
  for (const optimize of ownedLevels(2, 'speed')) for (const [canon, spellings] of [
    ['for (let i = k; i < n; ++i)', ['for (let i = k; n > i; i = 1 + i)', 'for (let i = k; i < n; i = i + 1)', 'for (let i = k; n > i; i -= -1)', 'for (let i = k; i < n; i = i - -1)']],
    ['for (let i = k; i < n; i += d)', ['for (let i = k; i < n; i = i + d)', 'for (let i = k; n > i; i = d + i)']],
  ]) {
    const want = wat(src(canon), { optimize })
    for (const s of spellings) ok(wat(src(s), { optimize }) === want, `${s} compiles as ${canon} at ${optimize}`)
  }
})

test('normalize: a test turned round, negated or both is the one test, its counter at an offset or not', () => {
  const src = (loop) => `const a = new Float64Array(64)\nexport let f = (k, n) => { let s = 0; ${loop} s += a[i]; return s }`
  // (the constants where they are used: a pool numbers them in the order the source reads them)
  for (const optimize of ownedLevels(2, 'speed').map(level => ({ level, poolFloats: false, hoistConstantPool: false }))) for (const [canon, spellings] of [
    ['for (let i = k; i + 1 < n; ++i)', ['for (let i = k; n > i + 1; ++i)']],
    ['for (let i = k; i - 1 <= n; ++i)', ['for (let i = k; n >= i - 1; ++i)']],
    ['for (let i = 0; i + 1 < 9; ++i)', ['for (let i = 0; 9 > i + 1; ++i)', 'for (let i = 0; !(i + 1 >= 9); ++i)', 'for (let i = 0; !(9 <= i + 1); ++i)']],
    ['for (let i = 0; i < 9 && a[i] !== n; ++i)', ['for (let i = 0; !(i >= 9 || a[i] === n); ++i)', 'for (let i = 0; !(9 <= i || a[i] === n); ++i)', 'for (let i = 0; !(!(i < 9) || a[i] === n); ++i)']],
    // (an equality is told apart from its negation whatever the two hold)
    ['for (let i = 0; i !== n; ++i)', ['for (let i = 0; n !== i; ++i)', 'for (let i = 0; !(i === n); ++i)', 'for (let i = 0; !(n === i); ++i)']],
    // (the counter the loop moves is the one on the left, another loop's on the right)
    ['for (let j = 0; j < 5; ++j) for (let i = 0; i < j; ++i)', ['for (let j = 0; j < 5; ++j) for (let i = 0; j > i; ++i)', 'for (let j = 0; 5 > j; ++j) for (let i = 0; !(j <= i); ++i)']],
  ]) {
    const want = wat(src(canon), { optimize })
    for (const s of spellings) ok(wat(src(s), { optimize }) === want, `${s} compiles as ${canon} at ${optimize.level}`)
  }
  // (a side that may be NaN keeps its negation: `!(i >= n)` goes round where `i < n` does not)
  ok(wat(src('for (let i = k; !(i >= n); ++i)'), { optimize: 0 }) !== wat(src('for (let i = k; i < n; ++i)'), { optimize: 0 }), 'a bound of any Number')
})

// Programs on the edges, each against Node at every level.
const CASES = [
  // a step and its remainder, fused: a phase from any start, a remainder by zero and by a fraction, a string's sum
  ['export let f = (n) => { let ph = n, s = 0; for (let i = 0; i < 40; i++) { ph += 3.7; ph %= 8; s += ph } return s }', [0, -5, 2.5, NaN, undefined, 1e300, 2 ** 53, -0, Infinity]],
  ['export let f = (n) => { let ph = n, s = 0; for (let i = 0; i < 40; i++) { ph -= 0.3; ph = ph % 1; s += ph } return s }', [0, -5, 2.5, NaN, 1e300, -(2 ** 53), -0]],
  ['export let f = (n) => { let p = 0, s = 0; for (let i = 0; i < 9; i++) { p += 3; p %= n; s += p } return s }', [5, 0, -3, 2.5, NaN, Infinity]],
  ['export let f = (n) => { let p = -4; p += 0; p %= 4; return 1 / p + n }', [0]],
  ['export let f = (n) => { let t = "" + n, s = 0; for (let i = 0; i < 4; i++) { t += 1; t %= 7; s += t } return s }', [3, 12, 0.5, -2]],
  ['export let f = (n) => { const N = 16; let p = n | 0, s = 0; for (let i = 0; i < 40; i++) { p += 5; p %= N; s += p } return s }', [0, 3, -7, 100]],
  // a NaN bound: `!(i >= n)` runs where `i < n` would not
  ['export let f = (n) => { let i = 0, s = 0; while (true) { if (i >= n) break; s += i; i++; if (i > 50) break } return s }', [10, NaN, 3.5, -1, undefined, '7']],
  // the test its one exit: a copy over the bound's word reads `i < n` (plan/integral-loops.js), the loop as written the rest
  ['export let f = (n) => { let i = 0, s = 0; while (true) { if (i >= n) break; s += i * 2; i++ } return s }', [10, 3.5, -1, 0, '7', 47.5]],
  ['export let f = (n) => { const a = new Float64Array(16); let i = 0; while (true) { if (i >= n) break; a[i] = i + 0.5; i++ } let s = 0; for (let k = 0; k < 16; k++) s += a[k]; return s }', [16, 3.5, -2, 0, '9']],
  // the counter at an offset of either side, a NaN bound among the rest; two exits read as one test
  ['export let f = (n) => { let s = 0; for (let i = 0; n > i + 1; i++) s += i; for (let i = 9; n <= i - 2; i--) { s += i; if (i < -20) break } return s }', [10, 3.5, -1, 0, NaN, Infinity > 1 ? 47.5 : 0]],
  ['export let f = (n) => { const a = [3, 1, 4, 1, 5, 9, 2, 6]; let i = 0, s = 0; while (true) { if (i >= 8 || a[i] === n) break; s = s * 10 + a[i]; i++ } return s * 10 + i }', [4, 9, 7, NaN, 3, 6]],
  ['export let f = (n) => { const a = [3, 1, 4, 1, 5, 9, 2, 6]; let i = 0, s = 0; while (!(i >= n || a[i] === 9)) { s = s * 10 + a[i]; i++ } return s * 10 + i }', [4, 8, 2.5, 0, -1]],
  ['export let f = (n) => { const a = [3, 1, 4, 1]; let i = 0, s = 0; while (!(i >= 4 && s >= n)) { s += a[i & 3]; i++; if (i > 90) break } return s * 100 + i }', [4, 30, -1, NaN]],
  // a side that writes the counter stays where it is written
  ['export let f = (n) => { let i = 0, s = 0; while ((i = i + 1) + n > i) { s += i; if (i > 9) break } return s * 100 + i }', [1, 0, -1, 2.5]],
  // a flipped test over a string bound converts it, either way round
  ['export let f = (n) => { let s = 0; for (let i = 0; n > i; i -= -1) s += i; return s }', [5, '5', 2.5, NaN]],
  // a left side that calls: it reads after the counter now, and writes nothing the test reads
  ['export let f = (n) => { let s = 0, c = 0; const g = () => { c++; return n }; for (let i = 0; g() > i; i = i + 1) s += c; return s * 100 + c }', [4, 0]],
  ['export let f = (n) => { let s = 0, i = 0; do { s++; i++ } while (i < 3); i = 5; do { s += 10; i++ } while (i < 3); return s * 100 + i }', [0]],
  ['export let f = (n) => { let i = 0, s = 0; if (i < n) do { i++; if (i % 2) continue; s += i } while (i < n); return s }', [0, 7, 7.5, NaN]],
  // a flag loop the source wrote, its flag read after it
  ['export let f = (n) => { let i = 0; let go = true; while (go || i < 3) { go = false; i++ } return go ? -1 : i + n }', [0]],
  // the counter written between its literal and the loop
  ['export let f = (n) => { let s = 0; let i = 0, j = (i = n, 0); do { s += 1; i++ } while (i < 3); return s * 100 + i + j }', [9, 0]],
  ['export let f = (n) => { let s = 0, i = 0; L: do { i++; if (i % 3 === 0) continue L; s += i } while (i < 9); return s + n }', [0]],
  // a do-while its test may fail on entry: the body once, a continue to the test, a labeled one from a nested loop, a break and a return
  ['export let f = (n) => { let s = 0, i = n; L: do { i++; for (let j = 0; j < 3; j++) { if (j === i) continue L; s += j } if (i === 5) continue; if (s > 40) break; if (i === 7) return -s } while (i < 6); return s * 100 + i }', [0, 3, 9, NaN, 2.5]],
  ['let S = 0, I = 9\ndo { S += I; I++ } while (I < 4)\nexport let f = (n) => S * 100 + I + n', [0]],
  // a counter from a parameter, a Number of the summary's, of every value; and one a helper is handed a string and a number for
  ['export let f = (n) => { let s = 0; for (let i = n - 3; n > i; i = 1 + i) s += i; let j = n; while (j < n + 2) { s += j; j -= -1 } return s }', [5, 2.5, NaN, -0, 2 ** 52]],
  ['const count = (a, b) => { let r = 0; for (let i = a; b > i; i += 1) { r += 1; if (r > 40) break } return r }\nexport let f = (n) => count(String(n), 5) + count(n, 5) * 100', [0, 3, 2.5]],
  // a counter a closure steps is no Number by syntax
  ['export let f = (n) => { let i = 0, s = 0; const bump = () => { i += 2 }; for (; i < n; i += 1) { s++; if (s % 3 === 0) bump() } return s * 1000 + i }', [10, 11]],
  ['export let f = (n) => { let s = 0; for (let i = -0; i < 2; i -= -1) s += 1 / i; return s + n }', [0]],
  ['export let f = (n) => { let s = "1"; for (let i = 0; i < n; i++) s += 1; let t = 0; for (let k = "0"; k < n; k = k + 1) t++; return s + t }', [3]],
  ['const N = 6\nlet g = 0\nfor (let k = 0; N > k; k += 1) g += k\nexport let f = (n) => g + n', [1]],
  ['export let f = (n) => { let s = 0; out: for (let j = 0; j < 3; j++) { let i = 0; while (true) { if (i > n) break out; if (i >= 4) break; s += i * 10 + j; i = i + 1 } } return s }', [2, 9]],
  // an integer counter toward a constant: `<=` a step below it, `!==` met from below, and the edges no rewrite takes
  ['const N = 7\nexport let f = (n) => { let s = 0; for (let i = 0; i <= N - 1; i++) s += i; return s * 10 + n }', [0, 2]],
  ['export let f = (n) => { let s = 0; for (let i = -3; i <= 2.5; i++) s += i; return s + n }', [0]],
  ['export let f = (n) => { let s = 0; for (let i = -3; i !== 4; i = 1 + i) s += i * i; return s + n }', [0]],
  ['const N = 5\nexport let f = (n) => { let s = 0; for (let i = 7; i !== N; i++) { s++; if (s > 20) break } return s + n }', [0]],
  ['export let f = (n) => { let s = 0; for (let i = 0; i !== 4.5; i++) { s++; if (s > 9) break } return s + n }', [0]],
  ['export let f = (n) => { let s = 0; for (let i = 0; i !== 6; i++) { s += i; if (i === 2) i = 9; if (s > 40) break } return s + n }', [0]],
  // a counter stepped down in its test: the trips, the counter where the loop leaves it, a break, a continue, a label
  ...['i-- > 0', 'i--', '--i >= 0', '--i > 0', '--i', 'i-- >= 2', 'i-- > 1', 'i-- !== 1', '--i !== 1', 'i-- != 0', '0 < i--', 'i-- > -3', '--i >= -2', 'i-- > 7', 'i-- !== 6', 'i-- > 0.5', 'i-- > NaN'].map(t =>
    [`export let f = (n) => { let s = 0, c = 0; let i = 6; while (${t}) { if (++c > 40) break; s = s * 3 + i } return s * 1000 + i * 10 + c + n }`, [0]]),
  ...['i-- > 0', 'i--', '--i >= 0', '--i'].map(t =>
    [`export let f = (n) => { let s = 0; let i = 9; while (${t}) { if (i === 7) continue; if (i === n) break; s = s * 2 + i } return s * 100 + i }`, [3, 0, -1, 8, 7]]),
  ...['i--', 'i-- > 0', '--i > 0'].map(t =>
    [`export let f = (n) => { let s = 0; let i = 5; L: while (${t}) { for (let j = 0; j < 4; j++) { if (j === i) continue L; if (j + i === n) break L; s += j * 10 + i } } return s * 100 + i }`, [9, 6, 3]]),
  ['export let f = (n) => { let s = 0; for (let i = 7; i--;) s = s * 2 + i; let t = 0; for (let k = 5, m = 2; k-- > m;) t = t * 4 + k; let u = 0, j = 4; for (; j-- > 0; u++) s += j; return s * 10000 + t * 10 + u + j + n }', [0]],
  ['export let f = (n) => { let i = 6, j = i, s = 0; while (i--) s += j + i; let k = 2.5; while (k-- > 0) s += k; let m = "4"; while (m-- > 0) s += m; return s * 10 + i + k + m + n }', [0]],
  // from a length, a word, a parameter: every value of it, the counter read after
  ['const a = new Float64Array(9)\nexport let f = (n) => { for (let k = 0; k < 9; k++) a[k] = k * 1.5 + 1; let s = 0, i = a.length; while (i--) s = s * 0.5 + a[i]; let t = 0; for (let j = a.length; j-- > 4;) t += a[j]; const e = new Float64Array(0); let z = e.length; while (z--) s += 1e9; return s + t * 1000 + i + z + n }', [0]],
  ['export let f = (n) => { let s = 0, c = 0; let i = n | 0; while (i-- > 0) { if (++c > 30) break; s += i } return s * 100 + c + i }', [5, 0, -3, 2.9, NaN, 2 ** 31, -(2 ** 31), 2 ** 32 + 4, '6']],
  ['export let f = (n) => { let s = 0, c = 0; let i = n >>> 28; while (i--) { if (++c > 30) break; s += i } return s * 100 + c + i }', [5, -1, 2 ** 31, NaN]],
  ['export let f = (n) => { let s = 0, c = 0; let i = n; while (i-- > 0) { if (++c > 30) break; s += i } return s * 100 + c + i }', [5, 0, -3, 2.5, NaN, 1e-20, Infinity, '6', undefined]],
  ['export let f = (n) => { const a = [3, 1, 4, 1, 5]; let s = "", i = a.length; while (i--) s += a[i]; let w = "abc", j = w.length, r = ""; while (j-- > 0) r += w[j]; return s + r + i + j + n }', [0]],
  // a step down under a test that is no countdown's, and a `for` that declares its counter and steps another
  ...['i-- < 5', '--i <= 2', 'i-- === 3', '--i == 2', '5 > i--'].map(t =>
    [`export let f = (n) => { let s = 0, c = 0; let i = 3; while (${t}) { if (++c > 9) break; s = s * 3 + i } return s * 1000 + i * 10 + c + n }`, [0]]),
  ['export let f = (n) => { let s = 0, u = 0; for (let k = 5; k-- > 0; u++) s = s * 2 + k; for (let m = 4; --m; u += 2) s += m; return s * 100 + u + n }', [0]],
  // a body that takes the counter off the integers: the test of the value before the step and of the one after part
  ['export let f = (n) => { let s = 0, c = 0; let i = 4; while (i-- > 0) { if (++c > 20) break; if (c === n) i -= 0.5; s = s * 2 + i } return s * 100 + c + i }', [2, 1, 9]],
  // a length that is no array's, and a word that starts below zero read for truth: neither is the counted loop
  ['export let f = (n) => { const o = { length: n }; let s = 0, c = 0, i = o.length; while (i-- > 0) { if (++c > 9) break; s += i } return s * 100 + c + i }', [2.5, 3, -1, 1e-20]],
  ['export let f = (n) => { let s = 0, c = 0; let i = n | 0; while (i--) { if (++c > 12) break; s += i } return s * 100 + c + i }', [4, 0, -3]],
  ['export let f = (n) => { let s = 0, c = 0; let i = n >> 1; while (--i) { if (++c > 12) break; s += i } return s * 100 + c + i }', [9, 2, 0, -4]],
  // the reads of a countdown declared back along the statements, and of one a statement between names (the form
  // does not take it): in bounds, and past either end
  ...['s += 1', 's += i - i', 'const g = () => i; s += g() - i'].flatMap(mid => [
    [`const a = new Float64Array(8)\nexport let f = (n) => { for (let k = 0; k < 8; k++) a[k] = k + 0.25; let s = 0; let i = 8; ${mid}; while (i-- > 0) s += a[i]; let t = 0; let j = 9; t += 1; while (j-- > 0) t += a[j]; let u = 0; let m = 8; u += m - m; while (m-- > -2) u += a[m]; return [s, t, u, i, j, m].join() + n }`, [0]],
    [`const a = new Int32Array(8)\nexport let f = (n) => { for (let k = 0; k < 8; k++) a[k] = k * 3 + 1; let s = 0; let i = 8; ${mid}; while (--i >= 0) s = (s + a[i] * 3) | 0; let t = 0; let j = 8; t |= j - j; while (--j) t = (t ^ a[j]) | 0; return s * 1000 + t * 10 + i + j + n }`, [0]],
  ]),
  // a statement between that leaves before the loop, the counter read where it went
  ['export let f = (n) => { let i = 6; if (n > 3) return i; let s = 0; while (i-- > 0) s += i; return s * 10 + i }', [5, 1]],
  ['export let f = (n) => { let s = 0; for (let k = 0; k < 3; k++) { let i = 4; if (k === n) continue; while (i--) s = s * 2 + i + k } return s }', [1, 7]],
  // a binding written from its own value first: a string, a value the run alone knows, a module's binding, in each
  // place a statement stands; and the same operand order where the value writes the binding on its way
  ['export let f = (n) => { let s = ""; for (let i = 0; i < n; i++) s = s + i; let t = "x"; if (n > 2) t = t + n; else t = t + "y"; return s.length * 100 + t.length }', [0, 1, 5, 40]],
  ['const w = ["ab", 3, "c", 4.5]\nexport let f = (n) => { let s = w[n & 3]; for (let i = 0; i < 6; i++) s = s + w[i & 3]; return typeof s === "string" ? s.length : s }', [0, 1, 2, 3]],
  ['let G = 1\nexport let f = (n) => { for (let i = 0; i < n; i++) G = G * 1.5, G = G - i; let h = 7; h = h ** 2; h = h % (n + 3); h = h << 2; h = h >>> 1; h = h ^ n; return G + h }', [0, 1, 4, 9]],
  ['export let f = (n) => { let x = n; x = x + (x = 5); let y = "a"; y = y + (y = "b") + n; let z = n; z = z * (z = z + 1, z); return y + x + z }', [0, 3, 2.5]],
]

test('normalize: each rewrite answers what Node does', () => {
  for (const [src, args] of CASES) {
    for (const optimize of levels(0, 2, 'speed')) {
      // (a host a level: a row's module keeps what its calls wrote)
      const host = oracle(src).f, f = jz(src, { optimize }).exports.f
      for (const n of args) ok(Object.is(f(n), host(n)), `${src}\n  f(${n}) at ${optimize}: ${f(n)}, node ${host(n)}`)
    }
  }
})
