// A choice among literals that only tests read branches where each answer leads
// (src/optimize/branch-choices.js): the tests it writes, what it leaves alone, a population of
// random choices and readers run before and after it, and comparators in JavaScript against Node.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import encodeWat from 'watr/compile'
import { oracle, jz } from './util.js'
import { branchChoices } from '../src/optimize/branch-choices.js'

const g = (n) => ['local.get', n], k = (v) => ['i32.const', v]
const say = (n) => ['call', '$say', k(n)]
const pairs = ['$a', '$b', '$x', '$y'].map(n => ['param', n, 'f64'])
const ints = ['$a', '$b'].map(n => ['param', n, 'i32'])
const wrap = (params, ...body) => ['module', ['func', '$say', ['param', '$n', 'i32']], ['func', '$f', ...params, ['local', '$c', 'i32'], ['local', '$t', 'f64'], ...body]]
const at = (params) => 2 + params.length + 2
const pass = (params, ...body) => branchChoices(wrap(params, ...body))[2].slice(at(params))
const op = (name, a = '$a', b = '$b') => [name, g(a), g(b)]
const THREE = ['select', k(0), ['select', k(-1), k(1), op('f64.lt')], op('f64.eq')]
const reads = [
  ['if', ['i32.lt_s', g('$c'), k(0)], ['then', say(1)], ['else', ['if', ['i32.gt_s', g('$c'), k(0)], ['then', say(2)], ['else', say(3)]]]],
]

test('branchChoices: each way two values stand goes where its answer leads', () => {
  is(pass(pairs, ['local.set', '$c', THREE], ...reads),
    [['if', op('f64.lt'), ['then', say(1)], ['else', ['if', op('f64.le'), ['then', say(3)], ['else', say(2)]]]]],
    'less, then equal; a NaN with more, as the choice has it')
  const least = ['select', k(-1), op('f64.gt'), op('f64.lt')]
  is(pass(pairs, ['if', ['i32.le_s', least, k(0)], ['then', say(1)], ['else', say(2)]]),
    [['if', op('f64.gt'), ['then', say(2)], ['else', say(1)]]], 'a test two answers share asks once')
  is(pass(pairs, ['if', ['i32.lt_s', ['i32.sub', op('f64.gt'), op('f64.lt')], k(0)], ['then', say(1)]]),
    [['if', op('f64.lt'), ['then', say(1)]]], '(a > b) - (a < b) is a choice')
  is(pass(pairs, ['local.set', '$c', least], ['br_if', '$out', ['i32.eqz', g('$c')]], ['if', ['i32.lt_s', g('$c'), k(0)], ['then', say(1)], ['else', say(2)]]),
    [['if', op('f64.lt'), ['then', say(1)], ['else', ['if', op('f64.gt'), ['then', say(2)], ['else', ['br', '$out']]]]]],
    'two readers one behind the other')
})

test('branchChoices: an order keeps its sign, whichever test of the pair comes first', () => {
  for (const s of ['_s', '_u']) is(pass(ints, ['local.set', '$c', ['select', k(0), ['select', k(-1), k(1), op('i32.lt' + s)], op('i32.eq')]], ...reads),
    [['if', op('i32.lt' + s), ['then', say(1)], ['else', ['if', op('i32.gt' + s), ['then', say(2)], ['else', say(3)]]]]], s)
})

test('branchChoices: the word is written where something reads it past its tests, a jump\'s target or a handler included', () => {
  const sets = (n) => Array.isArray(n) ? (n[0] === 'local.set' && n[1] === '$c' ? 1 : 0) + n.reduce((s, c) => s + sets(c), 0) : 0
  const read = ['drop', g('$c')], out = ['if', ['i32.eqz', g('$c')], ['then', ['br', '$out']]]
  is(sets(pass(pairs, ['block', '$out', ['local.set', '$c', THREE], out, ...reads], read)), 3, 'read past the block, however it is left')
  is(pass(pairs, ['loop', '$out', read, ['local.set', '$c', THREE], out, ...reads])[0][3],
    ['if', op('f64.lt'), ['then', say(1)], ['else', ['if', op('f64.le'), ['then', ['local.set', '$c', k(0)], ['br', '$out']], ['else', say(2)]]]], 'read where a jump lands: on that way alone')
  is(sets(pass(pairs, ['block', '$out', ['local.set', '$c', THREE], out, ...reads], say(4))), 0, 'read by nothing')
  is(sets(pass(pairs, ['block', '$h', ['try_table', ['catch_all', '$h'], ['block', ['local.set', '$c', THREE], ...reads]]], read)), 3, 'read where a throw lands')
})

test('branchChoices: a statement that writes the word its own test held ends what the word answers', () => {
  const own = ['local.set', '$c', ['if', ['result', 'i32'], ['i32.lt_s', ['local.tee', '$c', THREE], k(0)], ['then', ['call', '$v']], ['else', k(1)]]]
  const out = pass(pairs, own, ...reads)
  is(out[0][1], op('f64.lt'), 'its own test is the pair\'s')
  is(out.slice(1), reads, 'the readers behind it ask the new word')
})

test('branchChoices: what it has no better code for stays', () => {
  const kept = (why, ...body) => is(pass(pairs, ...body), body, why)
  kept('tests of two pairs', ['local.set', '$c', ['select', k(0), ['select', k(-1), k(1), op('f64.lt')], op('f64.eq', '$x', '$y')]], ...reads)
  kept('a word no test reads', ['local.set', '$c', THREE], ['drop', g('$c')])
  kept('an operand that is a call', ['local.set', '$c', ['select', k(0), ['select', k(-1), k(1), op('f64.lt')], ['f64.eq', g('$a'), ['call', '$v']]]], ...reads)
  // (the first test to run reads $t as it was before the second writes it)
  kept('a local read ahead of its write', ['local.set', '$c', ['select', k(0), ['select', k(-1), k(1), ['f64.lt', g('$t'), g('$b')]], ['f64.eq', ['local.tee', '$t', g('$a')], g('$b')]]],
    ...reads)
})

// -- A population: choices over a pair by every operator, tees and all, their readers with jumps, returns, throws and
// writes of the word among them; each function answers alike before the pass and after it.
const population = (seed, type) => {
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
  const pick = (l) => l[rnd(l.length)], some = (n, f) => Array.from({ length: n }, f)
  const names = type === 'f64' ? ['lt', 'gt', 'le', 'ge', 'eq', 'ne'] : ['lt_s', 'gt_s', 'le_s', 'ge_s', 'eq', 'ne', 'lt_u', 'gt_u', 'le_u', 'ge_u']
  const lit = () => k(pick([-1, 0, 1, -1, 0, 1, 3, -2, 0])), word = () => pick(['$c', '$c', '$c', '$d'])
  const one = [type + '.const', 1]
  const operand = (n) => { const r = rnd(40); return r < 34 ? g(n) : r < 36 ? g('$t' + n[1]) : ['local.tee', '$t' + n[1], rnd(3) ? g(n) : [type + '.add', g(n), one]] }
  const compare = () => {
    const [p, q] = rnd(5) ? ['$a', '$b'] : ['$x', '$y'], swap = rnd(4) === 0, self = rnd(14) === 0
    const c = [type + '.' + pick(names), operand(swap ? q : p), operand(self === swap ? q : p)]
    return rnd(10) ? c : ['i32.eqz', c]
  }
  // (a comparator as it comes inlined: the first test to run writes what the others read)
  const chain = () => {
    const ns = names.length > 6 && rnd(3) ? names.slice(0, 6) : names, of = (p, q) => rnd(5) ? [type + '.' + pick(ns), p, q] : [type + '.' + pick(ns), q, p]
    const first = of(['local.tee', '$ta', g('$a')], ['local.tee', '$tb', g('$b')]), next = () => of(g('$ta'), g('$tb'))
    if (rnd(8) === 0) return ['i32.sub', first, next()]
    const last = rnd(3) ? ['select', lit(), lit(), first] : first
    return ['select', lit(), rnd(3) ? ['select', lit(), last, next()] : last, next()]
  }
  const test = (of) => { const r = rnd(12); return r < 1 ? of : r < 2 ? ['i32.eqz', of] : r < 3 ? ['i32.' + pick(['lt_u', 'ge_u']), of, k(pick([1, 2]))]
    : r < 4 ? ['i32.' + pick(['lt_s', 'gt_s', 'eq']), lit(), of] : ['i32.' + pick(['lt_s', 'gt_s', 'le_s', 'ge_s', 'eq', 'ne']), of, k(pick([0, 0, 0, 1, -1]))] }
  const step = () => ['local.set', '$r', ['i32.add', ['i32.mul', g('$r'), k(3)], rnd(4) ? k(rnd(50)) : g(pick(['$c', '$d', '$u']))]]
  const choice = (d) => {
    const r = rnd(20)
    if (d > 2 && r < 5) return ['if', ['result', 'i32'], rnd(2) ? ['local.tee', word(), chain()] : test(['local.tee', '$c', chain()]), ['then', rnd(3) ? g('$c') : chain()], ['else', rnd(3) ? chain() : choice(1)]]
    if (d > 1 && r < 14) return chain()
    if (d <= 0 || r < 16) return rnd(6) ? lit() : g(word())
    if (r < 18) return ['select', choice(d - 1), choice(d - 1), compare()]
    if (r < 19) return ['local.tee', '$d', choice(d - 1)]
    return ['if', ['result', 'i32'], compare(), ['then', ...some(rnd(2), step), choice(d - 1)], ['else', choice(d - 1)]]
  }
  const statement = (d) => {
    const r = rnd(26)
    return r < 11 || d <= 0 ? step() : r < 13 ? ['br', pick(['$out', '$in', '$L'])] : r < 14 ? ['return', g('$r')] : r < 15 ? ['local.set', word(), k(rnd(3))]
      : r < 16 ? ['throw', '$e'] : r < 17 ? ['br_if', pick(['$out', '$in']), test(g(word()))] : r < 19 ? ['if', compare(), ['then', statement(d - 1)]] : reader(d - 1)
  }
  const arm = (d) => some(rnd(8) ? 1 : rnd(3), () => statement(d))
  const chosen = (c, d) => ['local.set', '$u', ['if', ['result', 'i32'], c, ['then', ...(rnd(4) ? [] : [statement(d)]), k(rnd(9))],
    ['else', rnd(3) ? k(rnd(9)) : ['if', ['result', 'i32'], test(g(word())), ['then', k(rnd(9))], ['else', g(pick(['$c', '$u']))]]]]]
  const by = (c, d) => { const r = rnd(10); return r < 2 ? ['br_if', pick(['$out', '$in']), c] : r < 5 ? chosen(c, d) : ['if', c, ['then', ...arm(d)], ...(rnd(3) ? [['else', ...arm(d)]] : [])] }
  const reader = (d) => by(test(g(word())), d)
  const tail = () => [['local.set', '$r', ['i32.add', ['i32.mul', g('$r'), k(31)], rnd(2) ? k(rnd(9)) : ['i32.add', g(pick(['$c', '$d', '$u'])), rnd(2) ? g('$d') : k(1)]]]]
  const func = (i) => {
    const body = [rnd(2) ? ['local.set', '$c', choice(3)] : by(test(rnd(4) ? ['local.tee', '$c', choice(3)] : choice(3)), 2), ...some(rnd(4), () => reader(2)), ...tail()]
    return ['func', '$f' + i, ['export', `"f${i}"`], ['param', '$a', type], ['param', '$b', type], ['result', 'i32'],
      ...['$x', '$y', '$ta', '$tb', '$tx', '$ty'].map(n => ['local', n, type]), ...['$c', '$d', '$r', '$u', '$n'].map(n => ['local', n, 'i32']),
      ['local.set', '$x', g('$b')], ['local.set', '$y', g('$a')], ['local.set', '$c', k(5)], ['local.set', '$d', k(6)],
      ['block', '$out', ['loop', '$L', ['br_if', '$out', ['i32.gt_s', ['local.tee', '$n', ['i32.add', g('$n'), k(1)]], k(5)]], ['local.set', '$a', [type + '.add', g('$a'), one]],
        ['block', '$in', ...(rnd(4) ? body : [['block', '$h', ['try_table', ['catch_all', '$h'], ['block', ...body]]], ...tail()])], ...tail(), ['br_if', '$L', ['i32.lt_s', g('$n'), k(3)]]]],
      ...tail(), g('$r')]
  }
  return ['module', ['tag', '$e'], ...some(40, (_, i) => func(i))]
}
const VALUES = { f64: [0, -0, 1, -1, 2, NaN, Infinity, -3], i32: [0, 1, -1, 2, -3, 2147483647, -2147483648], i64: [0n, 1n, -1n, 2n, -3n, 9223372036854775807n, -9223372036854775808n] }

test('branchChoices: a population of choices and readers answers as it did', () => {
  const link = (m) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports
  const ask = (f, a, b) => { try { return f(a, b) } catch { return 'threw' } }
  let taken = 0
  for (const [seed, type] of [[1, 'f64'], [2, 'i32'], [3, 'f64'], [4, 'i64']]) {
    const was = population(seed, type), now = branchChoices(structuredClone(was)), wrong = []
    for (let i = 2; i < was.length; i++) if (JSON.stringify(was[i]) !== JSON.stringify(now[i])) taken++
    const a = link(was), b = link(now)
    for (const f of Object.keys(a)) for (const x of VALUES[type]) for (const y of VALUES[type]) if (ask(a[f], x, y) !== ask(b[f], x, y)) wrong.push(`${f}(${x}, ${y})`)
    is(wrong.slice(0, 5), [], `${type}, seed ${seed}`)
  }
  ok(taken > 80, `${taken} of 160 functions rewritten`)
})

// -- Comparators in JavaScript, each read by tests of every shape, by one key and by two.
const COMPARE = [
  'a === b ? 0 : a < b ? -1 : 1', 'a < b ? -1 : a > b ? 1 : 0', 'a > b ? 1 : a < b ? -1 : 0', 'b > a ? -1 : b < a ? 1 : 0',
  'a === b ? 0 : a < b ? -1 : a > b ? 1 : a === a ? 1 : -1', '(a > b) - (a < b)', 'a <= b ? a === b ? 0 : -1 : 1',
  '(a | 0) < (b | 0) ? -1 : (a | 0) > (b | 0) ? 1 : 0', '(a >>> 0) === (b >>> 0) ? 0 : (a >>> 0) < (b >>> 0) ? -1 : 1',
]
const READ = [
  'if (c < 0) s += 1; else if (c > 0) s += 100; else s += 10000', 'if (c === 0) return s + 7; s += c < 0 ? 3 : 500',
  'last = c; if (c === 0) break; if (c < 0) s += 3; else s += 500', 'if (c > 0) continue; s += c === 0 ? 11 : 13',
  'if (c < 0) s += 1; else if (c > 0) s += 100; s = s * 3 + c', 'if (c <= 0) s += 1; else s += 100',
]
test('branchChoices: comparators answer as Node has them', () => {
  for (const compare of COMPARE) {
    const src = `const v = [0, -0, 1, -1, 1.5, NaN, Infinity, -Infinity, 1e15, NaN, 2, 2]
class N { constructor(x, y, next) { this.x = x; this.y = y; this.next = next } }
let head = null
for (let i = 0; i < 24; i++) head = new N(v[i % 12], v[(i * 7) % 12], head)
const cmp = (a, b) => ${compare}
${READ.map((read, i) => `const order${i} = (p, q) => { ${i % 2 ? 'return cmp(p.x, q.x)' : 'const c = cmp(p.x, q.x); return c !== 0 ? c : cmp(p.y, q.y)'} }
const walk${i} = (p) => { let s = 0, last = 0, o = null, q = head; while (q !== null) { o = q; q = q.next; const c = order${i}(p, o); ${read} } return s + last * 7 }`).join('\n')}
export let run = () => { const out = []; for (let p = head; p !== null; p = p.next) out.push(${READ.map((_, i) => `walk${i}(p)`).join(', ')}); return out.join() }`
    is(jz(src, { optimize: 'speed' }).exports.run(), oracle(src).run(), compare)
  }
})
