// A walk's callback runs in the walk whatever shape its function takes (src/compile/plan/callbacks.js,
// src/compile/in-place.js, module/array/callback.js): one that returns early, writes a parameter, gives
// it a default or takes it apart, makes a function, is handed over by its name, stands in another walk
// or sorts. It answers what it answered as a function called once an element, which is what the host
// answers: every program here runs under both.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import parseWat from 'watr/parse'
import { belowOpt, levels, onKernel } from './_matrix.js'
import { compile, jz, oracle, wat } from './util.js'

const HEAD = `const f64 = Float64Array.from([3, -1, 4, 1.5, -5, 9]), i32 = Int32Array.from([5, -3, 8, 0, 13, -21])
const u8 = Uint8Array.from([250, 3, 17, 0, 9, 128]), f32 = Float32Array.from([0.5, 1.25, -2, 3, 4, -8])
const short = Float64Array.from([2, -1, 8]), nums = [4, 1, -3, 7, 0, 2.5], pairs = [[1, 2], [3, -4], [0.5]]
const half = x => x / 2
function sign(x) { if (x < 0) return -1; if (x > 0) return 1; return 0 }
const down = (a, b) => b - a
`
// Every body its own function of one program: { name: body }, `head` before them.
const answers = (group, bodies, head = HEAD) => {
  const names = Object.keys(bodies), src = head + names.map((n, i) => `export let run${i} = () => { ${bodies[n]} }`).join('\n')
  const want = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    names.forEach((n, i) => is(got[`run${i}`](), want[`run${i}`](), `${group}, ${n} at ${optimize}`))
  }
}

test('walk callbacks: a function of any shape answers what it answers called', () => {
  answers('shape', {
    'an early return': `return f64.map((x, i) => { if (x < 0) return i; return x * 2 }).join()`,
    'returns in arms': `return nums.map(x => { if (x < 0) { return 'n' } else if (x === 0) return null; return x }).join()`,
    'no value on a path': `return nums.map(x => { if (x > 2) return x }).join('|')`,
    'a return in a loop': `return nums.map(x => { for (let k = 0; k < 5; k++) if (k * k > x) return k; return -1 }).join()`,
    'a return in a try': `return nums.map(x => { try { if (x > 3) throw x; return x } catch (e) { return -e } }).join()`,
    'a parameter written': `return [f64.map((x, i) => { x *= 2; i += 1; return x + i }).join(), f64.join()].join('|')`,
    'an accumulator written': `return nums.reduce((s, x) => { s += x; return s }, 0)`,
    'a default taken for a missing argument alone': `return nums.map((x, i, all, q = x + 1) => q).join() + [1, undefined, 3].map((x = 9) => x).join()`,
    'a default of an earlier parameter': `return nums.map((x, i, z, a = x, b = a + i) => a * b).join()`,
    'a function made inside': `return f64.map((x, i) => { const by = v => v * short[i]; return by(x) }).join()`,
    'a function made inside that writes': `let t = 0; nums.forEach(x => { const add = v => { t += v }; add(x); add(1) }); return t`,
    'a function kept': `return nums.map(x => () => x * 2).map(g => g()).join()`,
    'a function kept over a written parameter': `return nums.map(x => { x += 1; return () => x }).map(g => g()).join()`,
    'by name': `return nums.map(half).join() + nums.map(sign).join() + i32.map(sign).join() + nums.filter(sign).join()`,
    'by a local name': `const k = 3, by = (x, i) => x * k + i; return nums.map(by).join() + f32.map(by).join()`,
    'by a parameter': `const go = (g) => nums.map(g).join(); return go(half) + go(x => x + 1)`,
    'a builtin by name': `return ['1', '2', 'x'].map(Number).join() + nums.map(String).join() + nums.map(Math.abs).join()`,
    'a function expression': `return nums.map(function (x, i) { if (i & 1) return x; return -x }).join()`,
    'a function that names itself': `return [3, 4].map(function f(n) { return n < 2 ? 1 : n * f(n - 1) }).join()`,
  })
})

test('walk callbacks: a pattern takes its argument apart as the call did', () => {
  answers('pattern', {
    'a pair': `return pairs.map(([a, b]) => a + (b ?? 100)).join()`,
    'a pair folded': `return pairs.reduce((s, [a, b = 7]) => s + a * b, 0)`,
    'a pattern with an index': `return pairs.map(([a], i, all) => a + i + all.length).join()`,
    'a record': `return [{ v: 1, w: { z: 3 } }, { v: 4, w: { z: 5 } }].map(({ v, w: { z } }, i) => v * z + i).join()`,
    'a record with a rest': `return [{ a: 1, b: 2, c: 3 }].map(({ a, ...r }) => a + JSON.stringify(r)).join()`,
    'entries': `return Object.entries({ a: 1, b: 2 }).map(([k, v]) => k + v).join()`,
    'a string taken apart': `return ['ab', 'cd'].map(([p, q]) => q + p).join()`,
    'a name of the pattern written': `return pairs.map(([a, b = 0]) => { a += b; return a }).join() + pairs[0][0]`,
    'a missing record throws': `try { [null].forEach(({ v }) => v); return 'no' } catch (e) { return e.name }`,
    'a constant key': `const k = 'v'; return [{ v: 2 }].map(({ [k]: q }) => q).join()`,
    'what the call sees': `const f = ({ a }, b) => a + b, g = ({ a } = { a: 1 }, b) => a, h = (x = 1, { a }) => a; return [f.length, g.length, h.length, f({ a: 1 }, 2), g()].join()`,
    'arguments beside a pattern': `function f({ a }) { return arguments.length + a + arguments[0].a } return f({ a: 2 }, 1, 1)`,
  })
})

test('walk callbacks: a walk in a walk, and a Map or a Set walked', () => {
  answers('nested', {
    'rows': `let s = 0; pairs.forEach((r, j) => { r.forEach((x, i) => { s += x * (i + j) }) }); return s`,
    'a fold in a map': `return pairs.map(r => r.reduce((s, x) => s + x, 0)).join()`,
    'a fold started by the outer one': `return pairs.reduce((s, r) => r.reduce((t, x) => t + x, s), 0)`,
    'the outer return': `return pairs.map(r => { if (r.some(x => x < 0)) return -1; return r.length }).join()`,
    'three deep': `let n = 0; [1, 2].forEach(a => { [3, 4].forEach(b => { f64.forEach(c => { if (c < 0) return; n += a * b * c }) }) }); return n`,
    'a filter of rows that hold': `return pairs.filter(r => r.every(x => x > 0)).length`,
    'a Map': `const m = new Map([[1, 5], [2, -4]]); let s = ''; m.forEach((v, k, all) => { if (v < 0) return; s += k + ':' + v + all.size }); return s`,
    'a Set': `const m = new Set([3, 1, 8]); let s = 0; m.forEach((v, k) => { s = s * 10 + v + k }); return s`,
    'a Map that grows as it is walked': `const m = new Map([[1, 1]]); let n = 0; m.forEach((v, k) => { if (k < 5) m.set(k + 1, v * 2); n += v }); return n`,
    'a Map that loses an entry': `const m = new Map([[1, 1], [2, 2], [3, 3]]); let s = ''; m.forEach((v, k) => { m.delete(2); s += k }); return s`,
  })
})

test('walk callbacks: the array walked, by its own parameter and as the callback leaves it', () => {
  answers('array', {
    'read beside the element': `return f64.map((x, i, all) => x + (all[i + 1] ?? 0) * all.length).join()`,
    'its parameter written': `return nums.map((x, i, all) => { all = [9, 9, 9, 9, 9, 9]; return x + all[i] }).join() + nums.join()`,
    'its name written': `let xs = [3, 1, 2]; const r = xs.map((x, i, all) => { xs = [7, 7, 7]; return all[i] }); return r.join() + xs.join()`,
    'kept': `const xs = [3, 1, 2]; return xs.map((x, i, all) => ({ all, i })).map(o => o.all[o.i]).join()`,
    'shortened': `const xs = [1, 2, 3, 4]; let s = ''; xs.forEach((x, i) => { if (i === 1) xs.length = 2; s += x }); return s`,
    'shortened by its parameter': `const xs = [1, 2, 3, 4]; let s = ''; xs.forEach((x, i, all) => { if (i === 1) all.pop(); s += x }); return s`,
    'shortened by a call': `const xs = [1, 2, 3, 4], cut = () => { xs.length = 2 }; let s = ''; xs.forEach((x, i) => { if (i === 1) cut(); s += x }); return s`,
    'shortened by a conversion': `const xs = [1, 2, 3, 4], o = { valueOf() { xs.pop(); return 1 } }; let s = 0; xs.forEach(x => { s += o * x }); return s`,
    'shortened by a getter': `const xs = [1, 2, 3, 4], o = { get z() { xs.pop(); return 1 } }; let s = 0; xs.forEach(x => { s += o.z * x }); return s`,
    'shortened by an iterator': `const xs = [1, 2, 3, 4], it = { [Symbol.iterator]: function* () { xs.pop(); yield 1 } }; let s = 0; xs.forEach(x => { for (const y of it) s += y * x }); return s`,
    'a map of one shortened': `const xs = [1, 2, 3, 4]; const r = xs.map((x, i) => { if (i === 1) xs.length = 2; return x }); return r.length + '|' + r.join()`,
    'grown': `const xs = [1, 2, 3]; const r = xs.map((x, i) => { xs[i + 20] = i; return x * 2 }); return r.length + '|' + r.join() + '|' + xs.length`,
    'pushed to': `const xs = [1, 2, 3]; let n = 0; xs.forEach(x => { xs.push(x); n++ }); return n + '|' + xs.join()`,
    'an element deleted': `const xs = [1, 2, 3, 4]; let s = ''; xs.forEach((x, i) => { if (i === 0) delete xs[2]; s += x }); return s`,
    'holes': `const xs = [1, , 3]; let n = 0; xs.forEach(() => { n++ }); const r = xs.map((x, i) => x + i); return [n, r.length, 1 in r, xs.find(x => x === undefined), xs.findIndex(x => x === undefined), xs.reduce((a, b) => a + b)].join('|')`,
    'walked back and cut': `const xs = [0, 1, 2, 3, 4, 5]; let t = ''; xs.reduceRight((a, x, i) => { if (i === 4) xs.splice(0, 3); t += x; return a }, 0); return t`,
    'a length of another object': `const o = { length: 9 }; let t = 0; nums.forEach(x => { o.length = x; t += o.length }); return t`,
    'a fold of nothing': `try { return [].reduce((a, b) => a + b) } catch (e) { return e.name }`,
    'an own method by the name': `const xs = [1, 2]; xs.map = f => 'own' + f(5); return xs.map(x => [x].map(y => y + 1)[0])`,
  })
})

test('walk callbacks: other arrays read and written at the index', () => {
  answers('index', {
    'as long': `return f64.map((x, i) => x * i32[i]).join()`,
    'shorter': `return f64.map((x, i) => x * short[i]).join() + f64.map((x, i) => short[i] === undefined ? -1 : x).join()`,
    'two, one shorter': `let s = 0; f64.forEach((x, i) => { if (short[i] > 0) s += x * i32[i] }); return s`,
    'of a plain array\'s walk': `return nums.map((x, i) => x + f64[i] + u8[i]).join()`,
    'written, the last past its end': `const o = new Float32Array(4); f64.forEach((x, i) => { o[i] = x / 3 }); return o.join()`,
    'the array walked, written ahead': `const o = Float64Array.from([1, 2, 3, 4]); let s = 0; o.forEach((x, i) => { o[i + 1] = x * 2; s += x }); return s + o.join()`,
    'one the body replaces': `let w = short; return f64.map((x, i) => { if (i === 1) w = f64; return x + w[i] }).join()`,
    'from the walk of a length': `return Float64Array.from({ length: 5 }, (_, i) => i * (short[i] ?? 1)).join() + Array.from(f64, (x, i) => x + i32[i]).join()`,
  })
})

test('walk callbacks: a comparator answers any value, converted once to a Number', () => {
  const by = { 'a difference': '(a, b) => a - b', 'a string of one': '(a, b) => String(a - b)', 'null': '(a, b) => null', 'tests': '(a, b) => { if (a < b) return -1; if (a > b) return 1 }',
    'an object': '(a, b) => ({ valueOf: () => a - b })', 'a name': 'down', 'a counter beside': '(a, b) => { n++; return b - a }', 'a string or a number': `(a, b) => { const d = a - b; return d < 0 ? '-1' : d }` }
  const bodies = {}
  for (const [t, xs] of Object.entries({ array: '[3, 1, 2, 5, 4, -1, 0]', Float64Array: 'Float64Array.from([3, 1, 2, 5, 4, -1, 0])', Int8Array: 'Int8Array.from([3, 1, 2, 5, 4, -1, 0])' }))
    for (const [name, f] of Object.entries(by)) for (const m of ['sort', 'toSorted'])
      bodies[`${t}.${m} by ${name}`] = `let n = 0; const xs = ${xs}, r = xs.${m}(${f}); return [...r, ...xs, n > 0].join()`
  answers('sort', bodies)
})

// A callback runs in place whatever its values are: beside BigInts, each name of its body holds a BigInt as
// any other name does.
test('walk callbacks: beside BigInts, typeof and catch', () => {
  answers('BigInt', {
    'one that reads none': `let t = 0n; f64.forEach(() => { t += 1n }); return f64.map(x => { if (x < 0) return 0; return x * 2 }).join() + t`,
    'one that reads one': `return [3n, -1n, 9007199254740993n].map((x, i) => { if (x < 0n) return -x; return x + BigInt(i) }).join()`,
    'one that may': `return [1n, 2, 'q', 4.5].map(x => { if (typeof x === 'bigint') return x * 2n; return x }).join()`,
    'a fold of them': `return [3n, -1n].reduce((s, x) => { s += x; return s }, 10n) + ''`,
    'a BigInt64Array walked': `let s = 0n; BigInt64Array.from([5n, -9007199254740993n]).forEach(x => { if (x < 0n) return; s += x }); return s + ''`,
    'typeof of a Number': `return nums.map(x => { if (typeof x === 'number') return x + 1; return 0 }).join()`,
    'catch beside': `let n = 0; nums.forEach(x => { try { if (x > 3) throw x; n += x } catch (e) { n -= e } }); return n`,
  })
})

// The answers alone would hold for closures called an element at a time.
test('walk callbacks: no closure is called at the default level', () => {
  const SHAPES = {
    'an early return': `f64.map((x, i) => { if (x < 0) return i; return x * 2 })[2]`,
    'a parameter written': `nums.map(x => { x += 1; return x * 2 })[2]`,
    'a default': `nums.map((x, i, all, q = 3) => x * q)[2]`,
    'a function made inside': `f64.map((x, i) => { const by = v => v * i; return by(x) })[2]`,
    'by name': `nums.map(sign)[2]`,
    'a pair': `pairs.map(([a, b]) => a * (b ?? 1))[1]`,
    'a walk in a walk': `pairs.map(r => r.reduce((s, x) => s + x, 0))[1]`,
    'a comparator': `f64.toSorted((a, b) => { if (a < b) return 1; if (a > b) return -1; return 0 })[0]`,
    'beside a BigInt': `(big += 1n, nums.map(x => { if (x < 0) return 0; return x })[1])`,
  }
  for (const [name, e] of Object.entries(SHAPES)) {
    const src = `${HEAD}${/\bbig\b/.test(e) ? 'let big = 0n\n' : ''}export let f = () => ${e}`
    const calls = JSON.stringify(parseWat(compile(src, { wat: true, optimize: 2 }))).match(/"(call_indirect|call_ref)"/g)
    ok(!calls, `${name}: ${calls?.length ?? 'no'} calls through a value`)
  }
})

// A class of the program walks what it holds by a method that calls the function it is handed.
const WALKED = `class List { constructor() { this.items = null; this.n = 0 }
    add(x) { if (this.items === null) this.items = new Array(4); else if (this.n >= this.items.length) { const more = new Array(this.n * 2); for (let i = 0; i < this.n; i++) more[i] = this.items[i]; this.items = more } this.items[this.n] = x; this.n += 1 }
    each(f) { for (let i = 0; i < this.n; i++) f(this.items[i], i) }
    some(f) { for (let i = 0; i < this.n; i++) if (f(this.items[i])) return true; return false }
    first(f) { let i = 0; while (i < this.n) { const x = this.items[i]; if (f(x)) return x; i++ } return null } }
  class Node { constructor(id) { this.id = id; this.depth = 0; this.outs = new List(); this.up = null } link(to) { this.outs.add(to); to.up = this } }
  const make = (n) => { const all = new List(); for (let i = 0; i < n; i++) all.add(new Node(i)); for (let i = 1; i < n; i++) all.items[i >> 1].link(all.items[i]); if (n > 5) all.items[n - 1].link(all.items[2]); return all }
`
const WALKS = {
  'a statement': `const all = make(9); let s = 0; all.each((x) => { s += x.id }); return s`,
  'a return': `const all = make(9), has = (l, v) => { return l.some((x) => x.id === v) }; return has(all, 4) + ',' + has(all, 40)`,
  'a test': `const all = make(9); let s = 0; for (let i = 0; i < 12; i++) if (!all.some((x) => x.id === i)) s += i; return s`,
  'a value among others': `const all = make(9); return 1 + (all.some((x) => x.id > 7) ? 2 : 3) * (all.first((x) => x.id * 2 === 6).id + 1)`,
  'a walk in a walk': `const all = make(12); let s = 0; all.each((a) => { a.outs.each((b) => { b.outs.each((c) => { s += c.id * (a.id + 1) }) }) }); return s`,
  'a walk in a walk, returned': `const all = make(12); let s = ''; all.each((a) => { if (a.id & 1) return; s += a.outs.some((b) => b.id > 6) ? a.id : '-' }); return s`,
  'a walk that calls its function again': `const all = make(12), seen = new List(); const visit = (x, d) => { x.depth = d; seen.add(x.id); x.outs.each((y) => { if (!seen.some((id) => id === y.id)) visit(y, d + 1) }) }
    visit(all.items[0], 0); visit(all.items[1], 1); let s = ''; seen.each((id) => { s += id + ':' + all.items[id].depth + ' ' }); return s`,
  'a counter a kept function reads': `const all = make(6), kept = []; for (let i = 0; i < 6; i++) { all.each((x) => { if (x.id === i) kept.push(() => i * 10 + x.id) }); if (i === 4) break } let s = 0; for (const k of kept) s += k(); return s`,
  'a loop left and gone on with': `const all = make(9); let s = 0; outer: for (let i = 0; i < 9; i++) { const k = i; all.items[i].outs.each((x) => { s += x.id - k }); if (all.some((x) => x.id === i * 5)) continue outer; if (i > 6) break outer; s += 100 } return s`,
  'a list that may be missing': `const all = make(9), lists = new List(); lists.add(all); lists.add(null); const at = (i) => i < lists.n ? lists.items[i] : null; let s = 0
    for (let i = 0; i < 2; i++) { const l = at(i); if (l !== null) l.each((x) => { s += x.id }) } try { at(1).each((x) => { s += x.id }) } catch (e) { s += e.name } return s`,
  'a list the walk grows': `const all = make(4); let k = 0; all.each((x) => { if (all.n < 9) all.add(new Node(x.id + 10)); k += x.id }); return k + ',' + all.n`,
  'a name the walk also uses': `const all = make(7); let i = 3, f = 2, x = 5; all.each((y) => { i += y.id; f++; x = i }); return [i, f, x].join()`,
  'a throw out of the walk': `const all = make(7); let s = 0; try { all.each((x) => { if (x.id === 4) throw new Error('at ' + x.id); s += x.id }) } catch (e) { return e.message + s } return s`,
  'a function handed on': `const all = make(7), twice = (l, f) => { l.each((x) => { f(x); f(x) }) }; let s = 0; twice(all, (x) => { s += x.id }); twice(all, (x) => { s -= x.depth }); return s`,
}

test('walk callbacks: a walk of the program\'s own class runs the function it is handed, wherever it is called', () => {
  answers('own class', WALKS, WALKED)
  if (onKernel() || belowOpt(2)) return
  // at speed the walk is spliced where it is called, its loop holding the function's body: no function of the walk's is left
  for (const name of Object.keys(WALKS).filter(n => n !== 'a function handed on'))
    ok(!/\(func \$List(m\d+)?(each|some|first)\b/.test(wat(`${WALKED}export let run = () => { ${WALKS[name]} }`, { optimize: 'speed' }).replace(/[\uE000-\uF8FF]/g, '')), `${name}: the walk is no function of its own`)
})
