// A small function that calls itself is spliced into its own calls (optimize/recurse.js), a function's last call of
// itself is the next round of a loop (optimize/recursion-loops.js): which functions, at which levels, and what they
// keep: the answers, the stack a deep recursion has, the memory a round gives back.
// Every place a call may stand, with the state written around it, is test/recursion-population.js.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels, onKernel } from './_matrix.js'
import { compile, jz, oracle, wat } from './util.js'
import parseWat from 'watr/parse'

const off = { recursionUnroll: false }
const text = (src, o) => wat(src, { optimize: { level: 'speed', watr: false, ...o } })
const taken = (src, o) => text(src, o) !== text(src, { ...o, ...off })
// How many calls of itself the function `name` holds.
const selfCalls = (src, name, o) => {
  const m = text(src, o), at = m.indexOf(`(func $${name}\n`), fn = m.slice(at, m.indexOf('\n  )\n', at))
  return [...fn.matchAll(/call \$(\w+)/g)].filter(c => c[1] === name).length
}
const answers = (src, calls) => {
  const js = oracle(src)
  for (const optimize of levels(false, 2, true, 'speed', 'size')) {
    const m = jz(src, { optimize }).exports
    for (const [name, ...args] of calls) is(m[name](...args), js[name](...args), `${name}(${args.join(', ')}) at ${JSON.stringify(optimize)}`)
  }
}

const TREE = `class Tree { constructor(v, l, r) { this.v = v; this.left = l; this.right = r } }
const grow = (d, v) => d === 0 ? null : new Tree(v, grow(d - 1, v * 2), grow(d - 1, v * 2 + 1))
`
const TAKEN = {
  'two calls under an add': TREE + `const sum = (t) => t === null ? 0 : t.v + sum(t.left) + sum(t.right)
    export let f = (n) => sum(grow(n, 1))`,
  'a call in a loop': `const place = (all, cols, a, b) => {
      if (cols === all) return 1
      let free = all & ~(cols | a | b), count = 0
      while (free !== 0) { const bit = free & -free; free ^= bit; count += place(all, cols | bit, (a | bit) << 1, (b | bit) >> 1) }
      return count
    }
    export let f = (n) => place((1 << n) - 1, 0, 0, 0)`,
  'calls as statements': `let s = 0
    const move = (n, a, b, c) => { if (n === 0) return; move(n - 1, a, c, b); s = (s * 3 + a * 7 + c) | 0; move(n - 1, b, a, c) }
    export let f = (n) => { s = 1; move(n | 0, 0, 1, 2); return s }`,
  'a call in a condition': `const odd = (n, k) => { if (n <= 0) return k; if (odd(n - 1, k ^ n) > 3) return n + k; return k * 2 }
    export let f = (n) => odd(n | 0, 5)`,
  'calls in the arms of a choice': `const pick = (n, k) => n <= 0 ? k : (n & 1 ? pick(n - 1, k + 1) : pick(n - 2, k * 2)) + n
    export let f = (n) => pick(n | 0, 1)`,
  'answers a local takes by arithmetic': `const mix = (n, k) => { if (n <= 0) return k & 3 ? 0.5 : -0; let s = k * 0.25; s = s * 3 - mix(n - 1, k ^ n); if (n === 4) return s; s = (mix(n - 2, k + 1) + 1) / (s + n * 8); return s }
    export let f = (n) => mix(n | 0, 6)`,
  'answers a local takes ahead of a last call': `const go = (n, k) => { if (n <= 0) return k; let s = 0; for (let i = 0; i < k; i++) s = s * 0.5 + go(n - 2, i); return s + go(n - 1, k) }
    export let f = (n) => go(n | 0, 3)`,
  'an answer added to what its arguments write': `const go = (n, k) => { if (n <= 0) return k; let s = n * 0.5, r = 0; for (let i = 0; i < (n & 1) + 2; i++) r = s * 5 + r + go(n - 1, (s = k * 0.25 + i) + 1); return r - s }
    export let f = (n) => go(n | 0, 9)`,
  'a function that leaves by a call of another': `let s = 0
    const mark = (n) => { s = (s * 5 + n) | 0; return s }
    const go = (n) => { if (n <= 0) return mark(n); if (go(n - 1) > 9 && (n & 1) === 1) return mark(n + 7); s ^= n; return go(n - 2) + 1 }
    export let f = (n) => { s = 1; return go(n | 0) }`,
}
const LEFT = {
  'a large body': `const deep = (n, a, b, c) => {
      if (n <= 0) return a + b * c
      const p = a * 0.5 + b * 0.25, q = b * 0.75 - c * 0.125, r = c * 0.5 + a * 0.375, u = p * q + r, v = q * r - p, w = r * p + q
      const x = u > v ? u - v : v - u, y = v > w ? v - w : w - v, z = w > u ? w - u : u - w
      const k = x < y ? (y < z ? x : z < x ? z : x) : (x < z ? y : z < y ? z : y)
      const g = p * x + q * y + r * z, h = p * y - q * z + r * x, i = p * z + q * x - r * y
      const l = g < 1 ? g : 1 / g, m = h < 1 ? h : 1 / h, o = i < 1 ? i : 1 / i
      return deep(n - 1, l * 0.5 + k, m * 0.5 - k, o * 0.5) * 0.5 + g * l + h * m + i * o + p * u + q * v + r * w + x * y * z
    }
    export let f = (n) => deep(n | 0, 0.5, 0.25, 0.125)`,
  'two functions that call each other': `const even = (n, k) => n <= 0 ? k : even(n - 3, k) + odd(n - 1, k ^ n)
    const odd = (n, k) => n <= 0 ? -k : 2 + even(n - 1, k + n)
    export let f = (n) => even(n | 0, 1)`,
  'a function a closure calls back': `let back = null
    const go = (n) => n <= 0 ? 1 : n + back(n - 1) + go(n - 2)
    export let f = (n) => { back = n > 6 ? (k) => k * 2 : (k) => go(k - 1) + 2; return go(n | 0) }`,
  "a call in a loop's test": `const spend = (n) => { let c = 0; while (n > 0 && spend(n - 1 - c) > c) c++; return n > 0 ? c + 1 : 0 }
    export let f = (n) => spend(n | 0)`,
  'a call in a try': `const go = (n) => { if (n <= 0) throw 1; let r = 0; try { r = go(n - 1) } catch (e) { r = n } return r + 1 }
    export let f = (n) => go((n | 0) + 1)`,
  'a call in an argument of another': `const nest = (n) => n <= 0 ? 0 : n - nest(nest(n - 1))
    export let f = (n) => nest(n | 0)`,
}

test('a small function is spliced into its own calls, a function some call of which must stay is not', () => {
  for (const [name, src] of Object.entries({ ...TAKEN, ...LEFT })) answers(src, [0, 1, 2, 5, 7].map(n => ['f', n]))
  if (belowOpt(2) || onKernel()) return
  for (const [name, src] of Object.entries(TAKEN)) ok(taken(src), `${name}: spliced`)
  for (const [name, src] of Object.entries(LEFT)) ok(!taken(src), `${name}: left as it is`)
})

test('the splice is the speed tier\'s, and the default\'s', () => {
  if (belowOpt(2) || onKernel()) return
  const src = TAKEN['two calls under an add'], at = (optimize) => wat(src, { optimize })
  const differs = (level) => at({ level }) !== at({ level, ...off })
  ok(differs('speed') && at(true) !== at(off), 'at the speed tier and by default')
  for (const level of [0, 1, 2, 'size']) ok(!differs(level), `not at ${level}`)
})

test('the size of a body and its calls set how deep it goes', () => {
  if (belowOpt(2) || onKernel()) return
  is(selfCalls(`const fib = (n) => n < 2 ? n : fib(n - 1) + fib(n - 2)
    export let f = (n) => fib(n | 0)`, 'fib', { recursionLoops: false }), 8, 'two calls in a small body: two levels')
  is(selfCalls(TAKEN['two calls under an add'], 'sum', { recursionLoops: false }), 4, 'two calls in a larger one: one')
  is(text(TAKEN['a call in a loop']).split('(block $__rs').length - 1, 2, 'one call: two')
})

test('a local takes a copy\'s answer at each way out of the copy', () => {
  if (belowOpt(2) || onKernel()) return
  const joined = (name) => /\(block \$__rs\d+\s*\(result/.test(text(TAKEN[name]))
  for (const name of ['a call in a loop', 'answers a local takes by arithmetic', 'answers a local takes ahead of a last call']) ok(!joined(name), name)
  ok(joined('an answer added to what its arguments write'), 'where the arguments write what is read ahead of them, the answers are joined')
})

test('a spliced function\'s float sum is added in the order written', () => {
  // (an accumulator the levels shared added a level's terms into its caller's: other last bits)
  const src = `const go = (m, x) => { if (m === 0) return x * 0.7; let s = 0, a = m; while (a !== 0) { const b = a & -a; a ^= b; s += go(m & ~b, x * 0.37 + b * 0.1) } return s }
    export let f = (m, x) => go(m | 0, x * 1)`
  const js = oracle(src).f
  for (const optimize of levels(false, 2, true, 'size')) {
    const { f } = jz(src, { optimize }).exports
    let differ = 0
    for (let m = 0; m < 64; m++) for (let k = 0; k < 8; k++) if (f(m, k * 0.137) !== js(m, k * 0.137)) differ++
    is(differ, 0, `of 512 at ${JSON.stringify(optimize)}`)
  }
})

test('a recursion that answers without the splice answers with it', () => {
  if (belowOpt(2) || onKernel()) return
  const deepest = (src, o) => {
    const { f } = jz(src, { optimize: { level: 'speed', recursionLoops: false, ...o } }).exports
    const reaches = (n) => { try { f(n); return true } catch (e) { if (e instanceof RangeError) return false; throw e } }
    // (the engine compiles it again as it runs, each tier with frames of its own size: the deepest of three searches)
    let most = 0
    for (let k = 0; k < 3; k++) {
      let lo = 1, hi = 1
      while (hi < 1e7 && reaches(hi)) { lo = hi; hi *= 2 }
      while (hi - lo > 64) { const mid = (lo + hi) >> 1; if (reaches(mid)) lo = mid; else hi = mid }
      most = Math.max(most, lo)
    }
    return most
  }
  for (const [name, src] of Object.entries({
    'a call under an add': `const go = (n, k) => n === 0 ? k : 1 + go(n - 1, k ^ n)
      export let f = (n) => go(n | 0, 1)`,
    'floats held across two calls': `const go = (n, a, b) => { if (n <= 0) return a * b; const p = a * 0.5 + b, q = b * 0.25 - a; const l = go(n - 1, p, q); return l * 0.5 + (n < 6 ? go(n - 3, q, p) : p) + q }
      export let f = (n) => go(n | 0, 1.5, 0.25)`,
    'a call in a loop': `const go = (n, k) => { let s = 0; for (let i = 0; i < k; i++) s += go(n - 1, n > 1 ? 1 : 0) + i; return s + 1 }
      export let f = (n) => go(n | 0, 1)`,
  })) {
    ok(taken(src, { recursionLoops: false }), `${name}: spliced`)
    const was = deepest(src, off), now = deepest(src)
    ok(now >= was, `${name}: ${now} levels where ${was} answered`)
  }
})

test('a round of a spliced function\'s loop gives back what its calls allocated', () => {
  if (belowOpt(2) || onKernel()) return
  const src = `const walk = (d, k) => { let t = 'abcdefghijkl' + k; if (d === 0) return t.length; let s = 0; for (let i = 0; i < k; i++) s += walk(d - 1, 3); return s + t.length }
    export let f = (k) => walk(2, k | 0)`
  ok(taken(src), 'spliced')
  const m = jz(src, { optimize: 'speed' })
  is(m.exports.f(200000), oracle(src).f(200000))
  ok(m.memory.buffer.byteLength <= 1 << 18, `${m.memory.buffer.byteLength} bytes after 800,000 calls that make a string each`)
})

const LOOPED = {
  'a last call alone': [`const steps = (n, k) => n <= 1 ? k : steps(n % 2 === 0 ? n / 2 : 3 * n + 1, k + 1)
    export let f = (n) => steps(n | 0, 0)`, 'steps', 0],
  'a word under an add': [`const bits = (n) => n === 0 ? 0 : ((n & 1) + bits(n >>> 1)) | 0
    export let f = (n) => bits((n | 0) * 77773)`, 'bits', 0],
  'a word under a product, other answers in other places': [`const prod = (n) => { if (n <= 0) return 1; if (n === 5) return Math.imul(3, prod(n - 2)); return Math.imul(n | 1, prod(n - 1)) }
    export let f = (n) => prod(n | 0)`, 'prod', 0],
  'words under an and, an or, a xor': [`const all = (n) => n <= 0 ? -1 : (n * 37 | 1) & all(n - 1)
    const any = (n) => n <= 0 ? 0 : (n * 37 & 129) | any(n - 1)
    const one = (n) => n <= 0 ? 5 : (n * 91) ^ one(n - 1)
    export let f = (n) => all(n | 0) * 3 + any(n | 0) * 5 + one(n | 0)`, 'all', 0],
  'a call before what it is joined to': [`const sum = (n, k) => n <= 0 ? k : (sum(n - 1, k ^ 5) + Math.imul(n, 7)) | 0
    export let f = (n) => sum(n | 0, 3)`, 'sum', 0],
  'arguments that trade places': [`const turn = (n, a, b, c) => n <= 0 ? (a * 100 + b * 10 + c) | 0 : turn(n - 1, b, c, a)
    export let f = (n) => turn(n | 0, 1, 2, 3)`, 'turn', 0],
  'a local that starts each call at nothing': [`const seen = (n, k) => { let last; if (n % 3 === 0) last = n; if (n <= 0) return k; return seen(n - 1, last === undefined ? k + 1 : k * 2) }
    export let f = (n) => seen(n | 0, 1)`, 'seen', 0],
  'a count that starts each call at zero': [`const run = (n, k) => { let c = 0; while (c < (n & 3)) c++; if (n <= 0) return k; return run(n - 1, (k * 3 + c) | 0) }
    export let f = (n) => run(n | 0, 1)`, 'run', 0],
  'out of a loop': [`const find = (n, k) => { for (let i = 0; i < 3; i++) if ((n + i) % 4 === 1 && n > 0) return find(n - 1 - i, k + i); return k + n }
    export let f = (n) => find(n | 0, 1)`, 'find', 0],
  'the last of two calls': [`const fib = (n) => n < 2 ? n : (fib(n - 1) + fib(n - 2)) | 0
    export let f = (n) => fib(n | 0)`, 'fib', 1],
}
const KEPT = {
  'a difference': [`const go = (n) => n <= 0 ? 0 : (n - go(n - 1)) | 0
    export let f = (n) => go(n | 0)`, 'go', 1],
  'two operators': [`const go = (n) => n <= 0 ? 1 : ((n + go(n - 1)) ^ 3) | 0
    export let f = (n) => go(n | 0)`, 'go', 1],
  'joined to what is read after it': [`let s = 0
    const go = (n) => { if (n <= 0) return 1; s = (s * 3 + n) | 0; return (go(n - 1) + s) | 0 }
    export let f = (n) => { s = 1; return go(n | 0) }`, 'go', 1],
  'joined to what its arguments write': [`const go = (n, k) => { if (n <= 0) return k; let x = 0; return (go(n - 1, (x = Math.imul(k, 7) ^ n) & 255) + x) | 0 }
    export let f = (n) => go(n | 0, 1)`, 'go', 1],
  'a last call whose answer nothing takes': [`let s = 0
    const down = (n, k) => { if (n <= 0) return; s = (s * 3 + k) | 0; down(n - 1, k ^ s) }
    export let f = (n) => { s = 1; down(n | 0, 7); return s }`, 'down', 1],
  'in a choice in a try': [`const go = (n, k) => { try { if (n <= 0) throw k; if (n % 3 !== 1) { return go(n - 1, k + 1) } } catch (e) { return e * 2 + n } return k }
    export let f = (n) => go(n | 0, 1)`, 'go', 1],
  'inside a try': [`const go = (n) => { if (n <= 0) throw 1; try { return go(n - 1) } catch (e) { return n } }
    export let f = (n) => go((n | 0) + 1)`, 'go', 1],
}

test('a last call under an associative operator, or none, is the next round of a loop', () => {
  for (const [, [src]] of Object.entries({ ...LOOPED, ...KEPT })) answers(src, [0, 1, 2, 5, 7, 12].map(n => ['f', n]))
  if (belowOpt(2) || onKernel()) return
  for (const [name, [src, fn, left]] of Object.entries({ ...LOOPED, ...KEPT })) is(selfCalls(src, fn, off), left, `${name}: calls left`)
  for (const level of [0, 1, 2, 'size']) is(wat(LOOPED['a word under an add'][0], { optimize: { level } }), wat(LOOPED['a word under an add'][0], { optimize: { level, recursionLoops: false } }), `not at ${level}`)
})

test('a float sum is reordered at the speed tier alone', () => {
  const src = `const sum = (n, x) => n <= 0 ? x : x * 0.1 + sum(n - 1, x * 0.7 + 0.3)
    export let f = (n, x) => sum(n | 0, x * 1)
    const zero = (n) => n <= 0 ? -0 : -0 + zero(n - 1)
    export let g = (n) => 1 / zero(n | 0)`
  answers(src, [['g', 3]])
  const js = oracle(src).f
  for (const optimize of levels(false, 2, true, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (let n = 0; n < 40; n++) is(f(n, 0.3), js(n, 0.3), `f(${n}) at ${JSON.stringify(optimize)}`)
  }
  if (belowOpt(2) || onKernel()) return
  is(selfCalls(src, 'sum', off), 0, 'speed: a loop')
  is(selfCalls(src, 'sum', { ...off, relaxedFloat: false }), 1, 'an exact sum: a call')
})

test('a looped recursion has no end of the stack to reach', () => {
  if (belowOpt(2) || onKernel()) return
  const src = `const go = (n, k) => n <= 0 ? k : ((n & 3) + go(n - 1, k ^ n)) | 0
    export let f = (n) => go(n | 0, 1)`
  let want = 1, sum = 0
  for (let n = 5000000; n > 0; n--) { sum = (sum + (n & 3)) | 0; want ^= n }
  is(jz(src, { optimize: 'speed' }).exports.f(5000000), (sum + want) | 0)
})

test('a round of a looped recursion is no loop of the program to the advisories', () => {
  if (belowOpt(2) || onKernel()) return
  const src = `const down = (n, k) => k === 0 ? n.v | 0 : down(n.next, k - 1)
    const loop = (n, k) => { while (k !== 0) { n = n.next; k-- } return n.v | 0 }
    export let f = (s) => { const t = JSON.parse(s); return down(t, 3) + loop(t, 3) }`
  is(selfCalls(src, 'down', off), 0, 'a loop')
  const { inspect } = compile(src, { optimize: { level: 'speed', ...off }, wat: true, inspect: true, warnings: { entries: [] } })
  is([...new Set(inspect.asked.map(call => call.fn))].join(), 'loop')
})

// The copies of a function that only adds its calls up add into the sum it returns, and share a parameter every call
// hands on: nqueens ran 1.04 of its time on x64 where each level kept a sum of its own.
test('a recursion that sums its calls adds them into one local where no order of them rounds', () => {
  const body = (one, add = '') => `const place = (all, cols) => {
      if (cols === all) return ${one}
      let free = all & ~cols, count = 0
      while (free !== 0) { const bit = free & -free; free ^= bit; count += place(all, cols | bit)${add} }
      return count
    }
    export let f = (all) => place(all, 0)`
  const sums = (src) => new Set([...text(src, {}).matchAll(/\(local \$(count\S*) /g)].map(m => m[1])).size
  if (!belowOpt(2) && !onKernel()) {
    is(sums(body('1')), 1, 'a count')
    is(sums(body('-3')), 1, 'a small integer')
    ok(sums(body('0.1')) > 1, 'fractions are rounded in the order written')
    ok(sums(body('4503599627370497')) > 1, 'so are large integers')
    ok(sums(body('1', ' * 0.5')) > 1, 'and a product of the answer')
    ok(!/local \$all_r/.test(text(body('1'), {})), 'the parameter handed on is one local')
  }
  for (const optimize of levels(0, 2, 'speed', 'size')) for (const src of [body('1'), body('-3'), body('0.1'), body('4503599627370497'), body('1', ' * 0.5'), body('-0')]) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const n of [0, 1, 7, 63, 127]) ok(Object.is(got.f(n), host.f(n)), `O${optimize} f(${n}): ${got.f(n)} for ${host.f(n)}`)
  }
})

test('a last call of a large function, joined to nothing, stays a tail call', () => {
  if (belowOpt(2) || onKernel()) return
  const steps = (n) => Array.from({ length: n }, (_, k) => `y = y * ${k + 1.5} + x / ${k + 2}`).join('; ')
  const src = (n) => `const pow = (x, y) => { if (x === -Infinity) return pow(-0, -y); ${steps(n)}; return y }
    export let f = (x, y) => pow(x, y)`
  is(selfCalls(src(4), 'pow', off), 0, 'a small one: a loop')
  is(selfCalls(src(40), 'pow', off), 1, 'a large one: the call')
  const joined = `const total = (x, y, n) => { if (n === 0) return 0; ${steps(40)}; return ((y & 3) + total(x, y, n - 1)) | 0 }
    export let f = (x, y) => total(x, y, 3)`
  is(selfCalls(joined, 'total', off), 0, 'joined to an answer: a loop, whose depth no stack bounds')
})

// A function that answers an array of fixed length answers its elements, a result each: no block a round or a splice makes holds them.
test('a function of several results calls itself: its answers are the host\'s', () => {
  const rows = [
    `const rec = (n, a) => { if (n > 0) { const [p, q] = rec(n - 1, a + n); return [p, q] } return [a, a * 2] }`,
    `const rec = (n, a) => { if (n > 0) { const [p, q] = rec(n - 1, a + n); return [q, p + 1] } return [a, a * 2] }`,
    `const rec = (n, a) => { if (n <= 0) return [a, 1]; return rec(n - 1, a + n) }`,
    `const rec = (n, a) => { if (n <= 0) return [a, 1]; const l = rec(n - 2, a), r = rec(n - 1, a + 1); return [l[0] + r[1], r[0] - l[1]] }`,
    `const rec = (n, a) => { let s = 0; for (let i = 0; i < 2 && n > 0; i++) { const [p] = rec(n - 1, a + i); s += p } return [s + a, n, s] }`,
    `const rec = (n, a) => { if (n <= 0) return [a, 1n]; const [p, q] = rec(n - 1, a * 0.5); return [p + n, q * 2n] }`,
  ]
  for (const row of rows) for (const optimize of ['speed', ...levels(0, 2, 3, 'size')]) {
    const src = `${row}\nexport let f = (n, a) => { const t = rec(n, a), [p, q] = rec(n + 1, a + 1); return t.join() + ':' + p + ':' + q }`
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const [n, a] of [[0, 1], [1, 2], [5, 0.5], [8, -3]]) is(got.f(n, a), host.f(n, a), `O${optimize} f(${n}, ${a}) of ${row}`)
  }
})
