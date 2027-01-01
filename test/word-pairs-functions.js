// Functions of 32-bit words as WAT, over 64-bit values kept as two: the spellings of sums, differences, shifts, rotates,
// products and exclusive ors of pairs of locals, near misses of them, random words beside, in blocks and loops with
// branches to any of them, with calls of word functions, of an opaque one and of one that never returns. Each runs as it
// is and as joinWordPairs (src/optimize/word-pairs.js) leaves it, whatever that costs, over words at the ends of their
// range: what it answers, the memory and the globals are the same after every call.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { compile as assemble } from 'watr'
import { joinWordPairs } from '../src/optimize/word-pairs.js'
import { wordCalls } from '../src/optimize/word-values.js'
import { sample, sampled } from './_population.js'

const isArr = Array.isArray, clone = (n) => isArr(n) ? n.map(clone) : n
const get = (x) => ['local.get', x], set = (x, e) => ['local.set', x, e], tee = (x, e) => ['local.tee', x, e], c = (k) => ['i32.const', k | 0], op = (o, ...a) => ['i32.' + o, ...a]
const top = (x) => op('shr_u', get(x), c(16)), low = (x) => op('and', get(x), c(65535)), total = (list) => list.reduce((a, b) => op('add', a, b))
const words = (names) => names.map(name => ['param', name, 'i32'])
const rng = (seed) => { let a = seed * 2654435761 >>> 0; return () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }

// ---- a module of one such function ----
const TWO = ['$al', '$ah', '$bl', '$bh'], HI = ['global.get', '$hi']
const WORD = [
  ['func', '$mul', ...words(TWO), ['result', 'i32'], ['local', '$x', 'i32'], ['local', '$t', 'i32'], ['local', '$k', 'i32'],
    set('$t', op('mul', low('$bl'), low('$al'))), set('$k', low('$t')), set('$t', op('add', op('mul', low('$bl'), top('$al')), top('$t'))), set('$x', top('$t')),
    set('$t', op('add', op('mul', top('$bl'), low('$al')), low('$t'))),
    ['global.set', '$hi', total([op('mul', top('$bl'), top('$al')), get('$x'), top('$t'), op('mul', get('$al'), get('$bh')), op('mul', get('$ah'), get('$bl'))])],
    op('or', op('shl', get('$t'), c(16)), get('$k'))],
  ['func', '$add', ...words(TWO), ['result', 'i32'], ['local', '$t', 'i32'],
    set('$t', op('add', get('$al'), get('$bl'))), ['global.set', '$hi', total([get('$ah'), get('$bh'), op('lt_u', get('$t'), get('$al'))])], get('$t')],
  ['func', '$rot', ...words(TWO.slice(0, 2)), ['result', 'i32'],
    ['global.set', '$hi', op('or', op('shr_u', get('$ah'), c(9)), op('shl', get('$al'), c(23)))], ['return', op('or', op('shr_u', get('$al'), c(9)), op('shl', get('$ah'), c(23)))]],
  // (its answer left ahead of a store)
  ['func', '$odd', ...words(TWO), ['result', 'i32'], ['local', '$t', 'i32'], op('add', get('$al'), get('$bl')), set('$t', op('add', get('$ah'), get('$bh')))],
]
const OTHER = [
  ['func', '$opaque', ...words(['$x']), ['result', 'i32'], ['global.set', '$g', op('add', op('mul', ['global.get', '$g'], c(33)), op('xor', get('$x'), HI))],
    ['i32.store', c(64), op('add', ['i32.load', c(64)], get('$x'))], op('xor', ['global.get', '$g'], c(77))],
  ['func', '$__throw_x', ['unreachable']],
]
const fx = { sets: (name, g) => name === '$opaque' && g === '$g', returns: (name) => name !== '$__throw_x' }, calls = wordCalls(WORD.map(clone))
// (a loop that would not end traps: each round of one takes of the fuel)
const fuel = (n) => {
  if (!isArr(n)) return n
  const out = n.map(fuel)
  if (n[0] === 'loop') out.splice(typeof n[1] === 'string' ? 2 : 1, 0, ['if', op('eqz', ['global.get', '$fuel']), ['then', ['unreachable']]], ['global.set', '$fuel', op('sub', ['global.get', '$fuel'], c(1))])
  return out
}
const GLOBALS = [['fuel', 0], ['hi', 5], ['g', 9]]
const build = (fn) => new WebAssembly.Instance(new WebAssembly.Module(assemble(clone(['module', ['memory', ['export', '"m"'], 1],
  ...GLOBALS.map(([name, v]) => ['global', '$' + name, ['export', `"${name}"`], ['mut', 'i32'], c(v)]), ...WORD, ...OTHER, fuel(fn)])))).exports
const run = (x, args) => {
  const M = new Uint32Array(x.m.buffer, 0, 300), out = []
  for (const a of args) {
    x.fuel.value = 3000
    let v
    try { v = x.f(...a) } catch (e) { v = /out of bounds/.test(e.message) ? 'outside' : 'trap' }
    // (a load no one reads may go: what follows one outside the memory is not compared)
    if (v === 'outside') return out.concat(v)
    out.push([v, M.reduce((h, w) => Math.imul(h ^ w, 16777619) + 1 | 0, 0), x.hi.value, x.g.value].join(' '))
    if (v === 'trap') { M.fill(0); x.hi.value = 5; x.g.value = 9 }
  }
  return out
}
const ENDS = [0, 1, -1, 2, 65535, 65536, 2147483647, -2147483648, 305419896, -65536, -1640531535]
const argsOf = (seed) => { const r = rng(seed ^ 0x5bd1e995), word = () => r() < 0.6 ? ENDS[Math.floor(r() * ENDS.length)] : r() * 4294967296 | 0; return Array.from({ length: 10 }, () => [word(), word(), word(), word()]) }
/** null where no pair was joined, '' where the function joined does what it did, else what it does in its place. */
const differs = (fn, args) => {
  const mine = clone(fn)
  if (!joinWordPairs(mine, fx, calls, true)) return null
  const want = run(build(fn), args), got = run(build(mine), args), i = want.findIndex((w, i) => w !== 'outside' && w !== got[i])
  return i < 0 ? '' : `f(${args[i]}) gives ${got[i]}, not ${want[i]}`
}

// ---- one drawn at random ----
const PAIRS = [['$a0', '$a1'], ['$b0', '$b1'], ['$c0', '$c1'], ['$d0', '$d1'], ['$p', '$q'], ['$r', '$s']], PARAMS = PAIRS.slice(4).flat(), OWN = PAIRS.slice(0, 4).flat()
const SPARE = ['$t', '$u', '$v', '$w'], HALF = Array.from({ length: 10 }, (_, i) => '$m' + i), CONSTS = [0, 1, -1, 2, 7, 31, 65535, 65536, -2147483648, 2147483647, 305419896, -1640531535]
const head = (locals) => ['func', '$f', ['export', '"f"'], ...words(PARAMS), ['result', 'i32'], ...[...OWN, ...SPARE, ...HALF].map(x => ['local', x, 'i32']), ['local', '$L', 'i64'], ...locals]
const shown = [...OWN, ...SPARE, ...PARAMS].map((x, i) => ['i32.store', 'offset=' + (1024 + 4 * i), c(0), get(x)])

function program(seed) {
  const r = rng(seed), pick = (l) => l[Math.floor(r() * l.length)], chance = (p) => r() < p, int = (n) => Math.floor(r() * n)
  // (few pairs and much control where the seed is odd: what a loop carries, met again and again)
  const dense = seed % 2 === 1, pairs = dense ? PAIRS.slice().sort(() => r() - 0.5).slice(0, 2 + int(2)) : PAIRS, names = dense ? [...pairs.flat(), '$t', '$u'] : [...OWN, ...SPARE, ...PARAMS]
  const locals = [], labels = []
  let uid = 0, size = 0
  // one of `table`, a weight ahead of each
  const draw = (table) => { let at = r() * table.reduce((n, [w]) => n + w, 0); for (const [w, make] of table) if ((at -= w) < 0) return make(); return table[0][1]() }
  const either = (o, a, b) => chance(0.5) ? op(o, a, b) : op(o, b, a), below = (a, b) => chance(0.5) ? op('lt_u', a, b) : op('gt_u', b, a)
  /** The items of a list joined by twos in some order. */
  const joined = (o, list) => { const l = [...list]; while (l.length > 1) { const a = l.splice(int(l.length), 1)[0], b = l.splice(int(l.length), 1)[0]; l.push(op(o, a, b)) } return l[0] }
  const name = () => get(pick(names))
  const expr = (d) => {
    size++
    const of = (o) => op(pick(o), expr(d - 1), expr(d - 1)), [x, y] = [pick(pairs), pick(pairs)], more = size < 260
    if (d <= 0 || chance(0.3)) return draw([[5, () => ['global.get', pick(['$g', '$hi'])]], [7, () => c(pick(CONSTS))], [18, name]])
    return draw([
      [20, () => of(['add', 'sub', 'xor', 'and', 'or', 'mul'])], [10, () => op(pick(['shl', 'shr_u', 'shr_s', 'rotl']), expr(d - 1), chance(0.9) ? c(1 + int(31)) : expr(d - 1))],
      [10, () => of(['lt_u', 'gt_u', 'ge_u', 'lt_s', 'eq', 'ne'])], [4, () => op('and', expr(d - 1), c(65535))], [5, () => ['select', expr(d - 1), expr(d - 1), cond(d - 1)]],
      [5, () => tee(pick([...OWN, ...SPARE]), expr(d - 1))], [4, () => op('load', op('and', expr(d - 1), c(60)))], [2, () => ['call', '$opaque', expr(d - 1)]],
      [3, () => chance(0.6) ? ['call', pick(['$mul', '$add', '$odd']), ...[...x, ...y].map(get)] : ['call', '$rot', ...x.map(get)]],
      [2, () => ['i32.wrap_i64', chance(0.5) ? get('$L') : ['i64.shr_u', get('$L'), ['i64.const', 32]]]],
      [3, () => more ? ['if', ['result', 'i32'], cond(d - 1), ['then', ...some(1), expr(d - 1)], ['else', ...some(1), expr(d - 1)]] : name()],
      [2, () => more ? ['block', ['result', 'i32'], ...some(2), expr(d - 1)] : name()],
    ])
  }
  const cond = (d) => draw([[2, () => op('and', expr(d), c(1 << int(3)))], [1, () => op(pick(['lt_u', 'gt_u', 'ge_u']), expr(d), expr(d))], [1, () => op('eqz', op('and', expr(d), c(3)))]])
  // ---- an operation on pairs, in one of its spellings ----
  const window = (l, h, k) => either(pick(['or', 'or', 'add', 'xor']), op('shr_u', get(l), c(k)), op('shl', get(h), c(32 - k)))
  const halves = ([z0, z1], lo, hi) => {   // both read before either is written
    const [t, u] = chance(0.5) ? ['$t', '$u'] : ['$v', '$w'], both = [set(z0, get(t)), set(z1, get(u))]
    return chance(0.7) ? [set(t, lo), set(u, hi), ...(chance(0.5) ? both : both.reverse())] : [set(t, lo), set(z1, hi), set(z0, get(t))]
  }
  const pairwise = () => {
    const Z = pick(pairs), [X, Y, W] = [pick(pairs), pick(pairs), pick(pairs)], [z0, z1] = Z, [x0, x1] = X, [y0, y1] = Y, k = 1 + int(31)
    const sum = () => {   // its carry counted in one of the ways
      const t = pick(['$t', '$v']), u = pick(['$u', '$w']), high = either('add', get(x1), get(y1)), own = chance(0.15) ? c(pick(CONSTS)) : null, lo = either('add', get(x0), own ?? get(y0))
      const by = below(get(t), chance(0.5) ? get(x0) : own ?? get(y0)), put = [set(z1, get(u)), set(z0, get(t))]
      return draw([
        [8, () => [set(t, lo), set(u, either('add', high, by)), ...put]], [3, () => [set(t, lo), set(u, high), set(z1, ['select', op('add', get(u), c(1)), get(u), by]), set(z0, get(t))]],
        [3, () => [set(t, lo), set(u, high), ['if', by, ['then', set(u, op('add', get(u), c(1)))]], ...put]], [3, () => [set(u, either('add', high, below(tee(t, lo), get(x0)))), ...put]],
        [3, () => [set(t, lo), set(u, either('add', get(x1), either('add', get(y1), by))), ...put]],
      ])
    }
    const difference = () => {
      const borrow = below(get(x0), get(y0)), high = op('sub', get(x1), get(y1))
      return halves(Z, op('sub', get(x0), get(y0)), draw([[5, () => op('sub', high, borrow)], [3, () => op('sub', get(x1), either('add', get(y1), borrow))], [2, () => ['select', op('sub', high, c(1)), high, borrow]]]))
    }
    const several = () => {   // an exclusive or, each half associated as it comes, a word more in it now and then
      const of = [X, Y, W, pick(pairs)].slice(0, 3 + int(2)), side = (i) => joined('xor', [...of.map(p => get(p[i])), ...chance(0.15) ? [name()] : []])
      return halves(Z, side(0), side(1))
    }
    const product = () => {   // by its half words
      const [x, y, z, w, a, lo, b, u, v, d] = HALF, high = [op('mul', get(w), get(y)), get(v), top(d), ...chance(0.3) ? [] : [op('mul', get(x0), get(y1)), op('mul', get(x1), get(y0))]]
      return [set(x, low(x0)), set(y, top(x0)), set(z, low(y0)), set(w, top(y0)), set(a, either('mul', get(z), get(x))), set(lo, low(a)), set(b, op('add', either('mul', get(z), get(y)), top(a))),
        set(u, low(b)), set(v, top(b)), set(d, op('add', either('mul', get(w), get(x)), get(u))), ...halves(Z, either('or', op('shl', get(d), c(16)), get(lo)), joined('add', high))]
    }
    return draw([
      [3, () => [set(z0, get(x0)), set(z1, get(x1))]], [21, sum], [10, difference], [16, () => chance(0.5) ? halves(Z, window(x0, x1, k), window(x1, x0, k)) : halves(Z, window(x1, x0, k), window(x0, x1, k))],
      [7, () => halves(Z, window(x0, x1, k), op(pick(['shr_u', 'shr_u', 'shr_s']), get(x1), c(k)))], [5, () => halves(Z, op('shl', get(x0), c(k)), window(x0, x1, 32 - k))],
      [12, () => { const o = pick(['xor', 'xor', 'xor', 'and', 'or']); return halves(Z, either(o, get(x0), get(y0)), either(o, get(x1), get(y1))) }], [9, several], [6, product],
      [4, () => [set('$t', chance(0.7) ? ['call', pick(['$mul', '$add']), ...[...X, ...Y].map(get)] : ['call', '$rot', ...X.map(get)]), set(z1, HI), set(z0, get('$t'))]],
      [2, () => [set(z0, c(pick(CONSTS))), set(z1, c(pick(CONSTS)))]], [4, () => halves(Z, get(x0), chance(0.8) ? get(x1) : op('shr_s', get(x0), c(31)))],
      [1, () => [set('$t', op('load', op('and', name(), c(56)))), set(z1, ['i32.load', 'offset=4', op('and', name(), c(56))]), set(z0, get('$t'))]],
    ])
  }
  const OPS = ['add', 'sub', 'xor', 'or', 'and', 'shl', 'shr_u', 'shr_s', 'lt_u', 'gt_u', 'mul']
  /** One token of it another: a near miss. */
  const spoiled = (list) => {
    const at = []
    const walk = (n) => { if (!isArr(n)) return; if (n[0] === 'local.get' || n[0] === 'i32.const' || OPS.includes(n[0].slice(4))) at.push(n); n.forEach(walk) }
    list = clone(list); list.forEach(walk)
    const n = pick(at)
    if (n[0] === 'local.get') n[1] = pick(names)
    else if (n[0] === 'i32.const') n[1] = chance(0.5) ? n[1] + pick([1, -1]) | 0 : pick(CONSTS)
    else if (chance(0.5)) n.push(n.splice(1, 1)[0])
    else n[0] = 'i32.' + pick(OPS)
    return list
  }
  const idiom = () => chance(0.2) ? spoiled(pairwise()) : pairwise()
  const some = (n) => Array.from({ length: n }, () => draw([[8, () => [set(pick([...OWN, ...SPARE]), expr(1))]], [3, pairwise], [9, () => []]])).flat()
  // ---- statements; a branch back to a loop counts its rounds ----
  const back = (l, e) => { const more = op('lt_u', tee(l.counter, op('add', get(l.counter), c(1))), c(l.n)); return e ? op('and', op('ne', e, c(0)), more) : more }
  const within = (on, d, n) => { labels.push(...on); const body = list(d, n); labels.length -= on.length; return body }
  const loop = (d) => {
    const id = uid++, l = { name: '$l' + id, counter: '$k' + id, n: 1 + int(3) }, out = { name: '$o' + id }
    locals.push(['local', l.counter, 'i32'])
    if (chance(0.5)) return [set(l.counter, c(0)), ['loop', l.name, ...within([l], d, 2 + int(2)), ['br_if', l.name, back(l)]]]
    return [set(l.counter, c(0)), ['block', out.name, ['loop', l.name, ...chance(0.3) ? some(1) : [], ['br_if', out.name, op('ge_u', get(l.counter), c(l.n))], ...within([out, l], d, 2 + int(2)), set(l.counter, op('add', get(l.counter), c(1))), ['br', l.name]]]]
  }
  const leave = () => {
    const l = pick(labels)
    if (l.counter) return [['br_if', l.name, back(l, cond(1))]]
    return chance(0.8) ? [['br_if', l.name, cond(1)]] : [['if', cond(1), ['then', ...some(1), ['br_table', l.name, pick(labels.filter(x => !x.counter)).name, op('and', expr(1), c(3))]]]]
  }
  const stmts = (d) => {
    size += 3
    if (size > 420 || d <= 0 || chance(labels.length > 2 ? 0.45 : dense ? 0.38 : 0.55)) { const list = idiom(); if (chance(0.12)) list.splice(int(list.length), 0, ...some(1)); return list }
    return draw([
      [labels.length > (dense ? 0 : 2) ? 12 : 0, leave], [labels.length ? 3 : 0, leave], [6, () => [set(pick(names), expr(2))]], [3, () => [['i32.store', ...chance(0.5) ? ['offset=4'] : [], op('and', expr(1), c(56)), expr(1)]]],
      [2, () => [['global.set', pick(['$g', '$hi']), expr(1)]]], [1, () => [set('$L', ['i64.or', ['i64.extend_i32_u', expr(1)], ['i64.shl', ['i64.extend_i32_u', expr(1)], ['i64.const', 32]]])]], [2, () => [['drop', expr(2)]]],
      [1, () => [['if', op('eq', expr(1), c(pick(CONSTS))), ['then', ['call', '$__throw_x'], ...chance(0.5) ? [['return', c(1)]] : []]]]],
      [1, () => [set(pick(OWN), ['if', ['result', 'i32'], op('eq', name(), c(pick(CONSTS))), ['then', ['call', '$__throw_x'], ['unreachable']], ['else', expr(1)]])]],
      [9, () => [['if', cond(1), ['then', ...list(d - 1, 1 + int(2))], ...chance(0.5) ? [['else', ...list(d - 1, 1)]] : []]]], [7, () => { const name = '$b' + uid++; return [['block', name, ...within([{ name }], d - 1, 2 + int(2))]] }],
      [8, () => loop(d - 1)], [1, () => [['if', cond(1), ['then', ...some(1), ['return', expr(1)]]]]],
    ])
  }
  const list = (d, n) => { const out = Array.from({ length: n }, () => stmts(d)).flat(), l = labels.length && chance(0.12) ? pick(labels) : null; if (l && !l.counter) out.push(['br', l.name]); return out }
  const body = [...OWN.map(x => set(x, op(pick(['add', 'xor', 'mul']), get(pick(PARAMS)), c(pick(CONSTS) | 1)))), ...list(3, 4 + int(5)), ...chance(0.8) ? shown : shown.slice(0, 4)]
  // (now and then no way reaches the function's end)
  const gone = () => [...some(1), ...chance(0.6) ? [['return', expr(1)]] : [['call', '$__throw_x'], chance(0.5) ? ['unreachable'] : c(3)]], arms = (e) => ['if', ['result', 'i32'], cond(1), ['then', ...gone()], ['else', ...e]]
  const end = !chance(0.12) ? op('xor', op('xor', get('$a0'), get('$b1')), get('$c0')) : pick([() => arms(gone()), () => ['block', ['result', 'i32'], ...gone()], () => ['return', get('$a0')], () => arms([expr(1)])])()
  return [...head(locals), ...body, end]
}

// (drawn once in 60,000: `$u` is the word of the round `$l` is in, read behind the branch that took the pair of its next one)
test('word pairs: a loop within reads the pair of the round it stands in past a branch back out of it', () => {
  const fn = [...head([['local', '$k', 'i32'], ['local', '$n', 'i32']]),
    ['block', '$out', ['loop', '$l', ['br_if', '$out', op('ge_u', get('$k'), c(2))], set('$u', get('$r')),
      ['block', '$past', ['loop', '$m', set('$c0', get('$u')), ['br_if', '$past', get('$n')],
        set('$v', op('xor', get('$r'), get('$p'))), set('$s', c(0)), set('$r', get('$v')),
        ['br_if', '$l', op('lt_u', tee('$k', op('add', get('$k'), c(1))), c(2))], set('$n', c(1)), ['br', '$m']]], ['br', '$l']]],
    set('$t', op('or', op('shl', get('$r'), c(12)), op('shr_u', get('$s'), c(20)))), set('$q', op('or', op('shr_u', get('$r'), c(20)), op('shl', get('$s'), c(12)))),
    ...shown, get('$t')]
  is(differs(fn, argsOf(1)), '')
})

const COUNT = 4000
test(sampled('word pairs: random functions of words do what they did once joined'), () => {
  const seeds = sample(Array.from({ length: COUNT }, (_, i) => i + 1), 'word pairs'), wrong = []
  let joined = 0
  for (const seed of seeds) {
    let said
    try { said = differs(program(seed), argsOf(seed)) } catch (e) { said = String(e.message).slice(0, 160) }
    if (said !== null) joined++
    if (said) wrong.push(`${seed}: ${said}`)
  }
  is(wrong.slice(0, 5), [], `${seeds.length} functions, ${joined} joined`)
  ok(joined > seeds.length * 0.8, `${joined} of ${seeds.length} hold a pair`)
})
