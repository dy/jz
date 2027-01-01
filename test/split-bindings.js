// An assignment that is a statement of a function's own list declares its value
// as a binding of its own, which the statements after it read
// (src/prepare/split-bindings.js, pass `splitBindings`). Each binding then holds
// one value and has its kind: an integer assigned after a float is an integer, a
// parameter the list reassigns is never written. A write nested in the list (an
// arm, a loop) assigns the binding of its place; a binding a closure names stays
// whole. Both forms answer what the host answers.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { T } from '../src/ast.js'
import { splitReassigned } from '../src/prepare/split-bindings.js'
import { reassignedNames } from '../src/prepare/ident-purity.js'
import { parse } from '../src/parse.js'
import { belowOpt, levels, onKernel, ownedLevels } from './_matrix.js'
import { agree, foldWords, funcWat, innermostLoops, oracle, run, wat, compile } from './util.js'
import { parse as probeParse, walk as probeWalk } from '../scripts/wat-probe.mjs'
import { shareSplitSlots } from '../src/optimize/split-slots.js'
import encodeWat from 'watr/compile'

const ARGS = [[1, 3], [5, 3], [-2, 3], [0.5, -7], [1e3, 0]]

test('binding census: nested lexical frames preserve shadowing and parameter-default writes', () => {
  const inputs = [
    ['', []],
    ['let a=()=>1; a=()=>2', ['a']],
    ['let a=()=>1; const f=a=>{a=2;return()=>{a++}}', []],
    ['let a=()=>1; const f=()=>{let a=0;return()=>{a++}}', []],
    ['let a=()=>1; const f=(x=(a=2))=>{let a=0;a++}', ['a']],
    ['let a=()=>1; const f=(a,x=()=>{a=2})=>x()', []],
    ['const f=a=>{a++}; const g=()=>{a++}', ['a']],
    ['const f=()=>{try{throw 1}catch(a){a=2}};a=3', ['a']],
    ['const f=({x:a},...b)=>{[a,b,c]=[1,2,3]}', ['c']],
    ['const f=()=>{(a)=2;obj.a=3;obj[0]=4}', ['a']],
    ['let a=1;[a,b]=[2,3];a++', ['a', 'b']],
    ['const f=()=>{{let a=1;a=2}}', []],
    ['const f=()=>{{let a=1}a=2}', ['a']],
    ['const f=()=>{for(let a=0;a<3;a++)b=a}', ['b']],
    ['const f=()=>{for(let a of b)a=1}', []],
    ['const f=()=>{for(let a of b);a=2}', ['a']],
    ['for(a of b);for([c] in d);e in f', ['a', 'c']],
    ['const f=()=>{let {a,b:[c]}=d;a=c=2}', []],
    ['{let a=1;a=2}', ['a']],
  ]
  let retained
  for (const [src, expected] of [...inputs, ...inputs.slice(0, 3)]) {
    const result = reassignedNames(parse(src))
    is([...result].sort(), expected, src || 'empty module')
    if (expected.length && !retained) retained = result
    if (retained) is([...retained], ['a'], 'later scans leave prior answers intact')
  }
  is([...reassignedNames(null)], [], 'zero-work scan')
  const src = `let target=()=>1;
    export function f(mode){
      const local=target=>{const nested=()=>{target=9};nested();return target};
      const defaults=(x=(target=()=>7))=>{let target=0;return x()};
      if(mode)defaults();return[local(3),target()]
    }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const expected = oracle(src), actual = run(src, { optimize })
    for (const mode of [0, 0, 1, 0]) is(actual.f(mode), expected.f(mode), `shadow/default sequence O${optimize}`)
  }
})

const programs = {
  'a split binding split again after folding an arm': 'export let f = (x, y) => { y = -x; let v = y; if (Math.round(3)) { y = v ? 0 : v } else { y = 0 } return ~y }',
  'a split binding split again with its old value still live': 'export let f = (x, y) => { y = -x; let v = y; if (Math.round(3)) { y = v ? x + 1 : v } else { y = 0 } return y + v }',
  'a parameter reassigned, compounds after it': 'export let f = (x, y) => { x = x < 0 ? -x : x; y += x; x *= 2; return x + y }',
  'a float, then its integer part, then a shift': 'export let f = (x) => { let y = x * 0.5; y = y | 0; y = y >>> 3; return y }',
  'a binding declared bare, assigned after': 'export let f = (x) => { let h; h = x | 0; h &= 0xff; return h }',
  'a hash: xor, shift and imul in turn': 'export let f = (x) => { let h = x | 0; h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16; return h >>> 0 }',
  'every compound operator': 'export let f = (x, y) => { let a = x; a += y; a -= 1; a *= 3; a /= 2; a %= 7; a **= 2; let b = x | 0; b &= 0xffff; b |= 0x10; b ^= 0x3; b <<= 2; b >>= 1; b >>>= 1; return a * 1e6 + b }',
  'a swap through a third': 'export let f = (a, b) => { let t = a; a = b; b = t; return a * 10 + b }',
  'a loop after the assignment writes the new binding': 'export let f = (n) => { let s = 0; s = n * 2; for (let i = 0; i < 4; i++) s += i; s = s + 1; return s }',
  'an arm after the assignment writes the new binding': 'export let f = (x, y) => { let r = x; r = r * 2; if (y > 0) r = r + y; else r -= 1; r += 0.5; return r }',
  'an assignment inside an expression': 'export let f = (x) => { let y = 0; y = x + 1; let z = (y = y * 2) + y; y += z; return y }',
  'a pattern assignment between two': 'export let f = (a, b) => { a = a + 1; [a, b] = [b, a]; b -= 1; return a * 10 + b }',
  'try, catch and finally': 'export let f = (x) => { let r = 0; r = x * 2; try { if (x > 3) throw 1; r += 1 } catch (e) { r = -r } finally { r += 100 } r *= 2; return r }',
  'a labeled loop': 'export let f = (x) => { let s = 0; s = x; out: for (let i = 0; i < 5; i++) { for (let j = 0; j < 5; j++) { if (j > x) continue out; s += 1 } } s = s * 2; return s }',
  'a string, then its length': 'export let f = (x) => { let v = "a" + x; v = v.length; v = v * 2; return v }',
  'a number, then a string of it': 'export let f = (x) => { let v = x * 2; v = "n" + v; v = v + "!"; return v }',
  'an absent value, then its default': 'export let f = (x) => { let u; u = x > 0 ? 1 : undefined; u = u ?? 7; return u }',
  'a key and a property of its name': 'export let f = (x) => { x = x + 1; const o = { x: 5, y: x }; return o.x * 100 + o.y }',
  'a shorthand property': 'export let f = (x) => { x = x + 1; const o = { x }; return o.x }',
  'a default that reads a parameter reassigned': 'const g = (a, b = a + 1) => { a = a * 2; return a + b }\nexport let f = (x) => g(x) + g(x, 1)',
  'a rest parameter reassigned': 'const g = (a, ...r) => { r = r.length; a += r; return a }\nexport let f = (x) => g(x, 1, 2)',
  'a generator between its yields': 'function* g(x) { x = x + 1; yield x; x = x * 2; yield x }\nexport let f = (x) => { let s = 0; for (const v of g(x)) s = s * 100 + v; return s }',
  'a callee with a loop that reads the argument': 'const acc = (v, n) => { let r = 0; for (let i = 0; i < n; i++) r = r + v; return r }\nexport let f = (x, y) => { x = acc(x, 3); y = acc(y, 2) + x; return x * 100 + y }',
  'a callee that returns out of its loop': 'const first = (v) => { for (let i = 1; i < 5; i++) { if (v * i > 4) return v * i } return v }\nexport let f = (x) => { x = first(x); x = first(x) + 1; return x }',
  'a loop that rereads the binding it writes': 'export let f = (x, y) => { let s = x; s = s * 2; let t = 0; for (let i = 0; i < 3; i++) { t += s; s = s + y } s = t + s; return s }',
  'a callee of a parameter reassigned': 'function helper(u) { if (u > 100) { return helper(u - 100) } return u + 1 }\nfunction half(v) { v = v * 0.5; return helper(v) }\nexport let f = (a) => half(a)',
}

// A closure reads the cell its calls share: an assignment after it is made reaches it.
const captured = {
  'a closure made before the assignment': 'export let f = (x) => { let a = 1; const g = () => a; a = x; return g() }',
  'a closure made between two assignments': 'export let f = (x) => { let a = 1; a = x + 1; const g = () => a; a = a * 2; return g() }',
  'a closure that writes': 'export let f = (x) => { let a = 1; const inc = () => { a += 1 }; inc(); a = a + x; inc(); return a }',
  'a closure over a parameter': 'export let f = (x) => { const g = () => x * 2; x = x + 1; return g() }',
  'a closure made in a loop': 'export let f = (x) => { let a = 0; const gs = []; for (let i = 0; i < 3; i++) gs.push(() => a + i); a = x; return gs[2]() }',
}

const agreeAll = (table, opts) => {
  for (const [name, src] of Object.entries(table)) {
    const host = oracle(src)
    for (const optimize of levels(0, 2, 3)) {
      const m = run(src, { optimize: opts ? { level: optimize, ...opts } : optimize })
      for (const args of ARGS) is(m.f(...args), host.f(...args), `${name} at ${optimize}: f(${args.join(', ')})`)
    }
  }
}

test('split bindings: a list of reassignments answers what the host answers', () => agreeAll(programs))
test('split bindings: a binding a closure names is one cell', () => agreeAll(captured))
test('split bindings: the bindings left whole answer the same', () => agreeAll({ ...programs, ...captured }, { splitBindings: false }))

test('split bindings: an integer assigned after a float is held as one', () => {
  if (belowOpt(2)) return
  const src = programs['a float, then its integer part, then a shift']
  // the float converts once; whole, the binding is a float and every integer crosses it
  const conversions = (text) => (text.match(/\(word\b/g) || []).length
  // (foldWords reads a conversion by its literals, kept inline: the speed tier pools float literals otherwise)
  const at = (src, o) => foldWords(wat(src, { optimize: { level: 3, poolFloats: false, ...o } })), split = at(src)
  is(conversions(split), 1, 'one conversion from the float')
  is((split.match(/f64\.convert_i32_[su]/g) || []).length, 1, 'only the export converts back to Number')
  ok(/\(f64\.convert_i32_[su]\s+\(i32\.shr_u/.test(split), 'the final shift stays integer through the export conversion')
  // (round a loop: a straight line's writes that nothing reads are dropped, and the whole binding's conversions with them)
  const loop = 'export let f = (x, n) => { let y = x * 0.5; y = y | 0; for (let i = 0; i < n; i++) y = (y ^ i) >>> 1; return y }'
  ok(conversions(at(loop, { splitBindings: false })) > conversions(at(loop)), 'the binding left whole converts again each round')
})

test('split bindings: a parameter the list reassigns reads its constant argument', () => {
  if (belowOpt(2)) return
  const src = 'const step = (x, k) => { k = k + 1; return x * k }\nexport const a = (x) => step(x, 7)\nexport const b = (x) => step(x, 7) + 1'
  const text = wat(src, { optimize: 3 })
  ok(/f64\.const 8\b/.test(text), 'k + 1 is 8')
  ok(!/\$k\b/.test(text), 'no parameter k is left')
  const host = oracle(src), m = run(src, { optimize: 3 })
  for (const x of [0, 1.5, -3]) { is(m.a(x), host.a(x), `a(${x})`); is(m.b(x), host.b(x), `b(${x})`) }
})

// What an exported parameter is used as is read off the split bindings: a read as a
// string flows back through the sum that made the value (src/summary demand, `STR`).
const strings = {
  'doubled, then sliced': 'export let f = (s) => { let x = s; x = x + x; x = x.slice(1); return x }',
  'a prefix added, then its length': 'export let f = (s, t) => { let x = s; x = t + x; x = x + "!"; return x.length }',
  'joined with a second, then searched': 'export let f = (s, t) => { let x = s; x += t; return x.indexOf("b") * 10 + x.charCodeAt(0) }',
  'through a helper that slices': 'const tail = (v) => v.slice(1)\nexport let f = (s) => { let x = s; x = x + x; return tail(x) }',
  'a copy of a sum, upper case': 'export let f = (s, t) => { let x = s + t; let y = x; y = y.toUpperCase(); return y }',
}

test('split bindings: a parameter read as a string through a sum is one', () => {
  for (const [name, src] of Object.entries(strings)) {
    const host = oracle(src)
    for (const optimize of levels(0, 2, 3)) {
      const m = run(src, { optimize })
      for (const args of [['ab', 'cd'], ['+1_000', 'b'], ['', 'xyz'], ['b', '']]) is(m.f(...args), host.f(...args), `${name} at ${optimize}: f(${args.map(a => JSON.stringify(a)).join(', ')})`)
    }
  }
})

// A parameter never read as a string is a number at the boundary (README, "Numeric export
// parameters"), whatever the level: the split is a form of the source, no pass of a level.
test('split bindings: the boundary reads a parameter the same at every level', () => {
  const src = 'export let f = (s) => { let x = s; x = x + x; return x }\nexport let g = (a, b) => { a = a + 1; b += a; return a + b }'
  const at = (optimize) => { const m = run(src, { optimize }); return [m.f('ab'), m.f(3), m.f('7'), m.g(1, 2), m.g('1', '2')] }
  const base = at(0)
  for (const optimize of ownedLevels(1, 2, 3, 'size')) is(at(optimize), base, `level ${optimize} answers as level 0`)
  is(base[1], 6, 'a number doubles')
})

// A binding of the type of the one it continues takes its slot
// (src/optimize/split-slots.js): the split costs no local and no byte.
test('split bindings: a binding of its predecessor\'s type takes its slot', () => {
  if (belowOpt(2)) return
  const rows = {
    'a parameter made a number': 'export let f = x => { x = +x; if (x > 0) return x; else return -x }',
    'two parameters made numbers': 'let mul = (x, y) => x * y\nexport let f = (x, y) => { x = +x; y = +y; return mul(x, y) + 1 }',
    'a count made a number before its loop': 'export let f = n => { n = +n; let s = 0; for (let i = 0; i < n; i++) s += i; return s }',
    'a float scaled in turn': 'export let f = (x) => { let y = x * 0.5; y = y + 1; y = y * y; return y }',
  }
  for (const [name, src] of Object.entries(rows)) {
    for (const level of ownedLevels('size', 3)) {
      const text = wat(src, { optimize: level })
      ok(!new RegExp(`\\(local \\$\\w*${T}s\\d+ `).test(text), `${name} at ${level}: no local of the split`)
    }
    is(compile(src, { optimize: 'size' }).length, compile(src, { optimize: { level: 'size', splitBindings: false } }).length, `${name}: the bytes of the binding left whole`)
  }
})

test('split bindings: a name set to zero does not keep its previous value', () => {
  const src = `const m = new Int32Array(8)
    const f = (a, n) => { m[1] = a; a = 0; while (n > 0) { a = 3; n-- } return a }
    export let g = (i, n) => { m[0] = i; return f(m[0], n) }`
  for (const optimize of ownedLevels(false, 1, 2, 3, 'size')) for (const n of [0, 1]) agree(src, 'g', [40, n], { optimize })
})

// A chain of bindings each continuing the one before is one slot, found by the slot's last access:
// asked of every access before it, 10,000 statements spent 0.45 s of a second's compile there at the
// level off (the statements row of test/limits.js: 5.9 times the time for four times the links).
// Held by the pass's share of the compile (opts.profile), as the analysis's is below.
test('split bindings: a chain of bindings takes one slot in a time in its length', () => {
  const n = 2000, name = (k) => k < 0 ? '$s' : `$s${T}s${k}`
  const chain = (n = 2000) => ['func', '$f', ['export', '"f"'], ['param', '$x', 'f64'], ['result', 'f64'], ['local', '$s', 'f64'],
    ...Array.from({ length: n }, (_, k) => ['local', name(k), 'f64']),
    ['local.set', '$s', ['f64.const', '1']],
    ...Array.from({ length: n }, (_, k) => ['local.set', name(k), ['f64.add', ['local.get', name(k - 1)], ['local.get', '$x']]]),
    ['local.get', name(n - 1)]]
  // the pass alone on chains of 2,000 and 8,000 bindings: four times the writes to the function's list, where
  // taking each shared declaration and each copy out of it by a splice of its own made sixteen. Counted,
  // not timed: on a runner three suites share, 40,000 bindings read 9.7 times the time of 10,000 and not 4.
  const writes = (n) => {
    let count = 0
    const f = new Proxy(chain(n), { set: (list, key, value) => { count++; list[key] = value; return true }, deleteProperty: (list, key) => { count++; return delete list[key] } })
    shareSplitSlots(f)
    return count
  }
  const w1 = writes(2000), w4 = writes(8000)
  ok(w1 > 0 && w4 <= 5 * w1, `8,000 bindings share in ${w4} writes of the list, 2,000 in ${w1}: at most 5 times`)
  const answer = (fn) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(['module', fn]))).exports.f(0.5)
  const before = answer(chain()), fn = chain()
  is(shareSplitSlots(fn), true, 'the chain shares')
  is(fn.filter(d => Array.isArray(d) && d[0] === 'local').length, 1, 'one local is left')
  is(answer(fn), before, 'the same answer')
  is(before, 1 + n * 0.5)
  // a binding read before its write, one of another type and one a loop writes while it holds the slot keep their own
  const kept = (decl, body) => { const f = ['func', '$f', ['param', '$x', 'f64'], ['result', 'f64'], ['local', '$s', 'f64'], ...decl, ...body]; shareSplitSlots(f); return f.filter(d => Array.isArray(d) && d[0] === 'local').map(d => d[1]) }
  const s0 = name(0), s1 = name(1)
  is(kept([['local', s0, 'f64']], [['local.set', s0, ['f64.add', ['local.get', '$s'], ['local.get', '$x']]], ['local.get', s0]]).join(), '$s', 'written after the slot\'s last access: shared')
  is(kept([['local', s0, 'f64']], [['local.set', s0, ['local.get', '$x']], ['local.set', '$s', ['local.get', s0]], ['local.get', '$s']]).join(), ['$s', s0].join(), 'the slot accessed after the write: kept')
  is(kept([['local', s0, 'f64']], [['drop', ['local.get', s0]], ['local.set', s0, ['local.get', '$s']], ['local.get', s0]]).join(), ['$s', s0].join(), 'read before its write: kept')
  is(kept([['local', s0, 'f64']], [['local.set', s0, ['local.get', '$x']], ['drop', ['local.get', '$s']], ['local.get', s0]]).join(), ['$s', s0].join(), 'the slot read after the write: kept')
  is(kept([['local', s0, 'f64']], [['local.set', s0, ['local.get', '$x']], ['local.set', '$s', ['f64.const', '2']], ['local.get', s0]]).join(), ['$s', s0].join(), 'the slot written after the write: kept')
  is(kept([['local', s0, 'f64'], ['local', s1, 'f64']], [['local.set', s0, ['f64.add', ['local.get', '$s'], ['local.get', '$x']]], ['local.set', s1, ['local.get', '$x']], ['drop', ['local.get', s0]], ['local.get', s1]]).join(), ['$s', s1].join(), 'the binding that took the slot read after the next is written: the next is kept')
  is(kept([['local', s0, 'i32']], [['local.set', s0, ['i32.trunc_sat_f64_s', ['local.get', '$s']]], ['f64.convert_i32_s', ['local.get', s0]]]).join(), ['$s', s0].join(), 'another type: kept')
  is(kept([['local', s0, 'f64']], [['loop', '$l', ['local.set', s0, ['f64.add', ['local.get', '$s'], ['local.get', '$x']]], ['br_if', '$l', ['f64.lt', ['local.get', s0], ['f64.const', '9']]]], ['local.get', s0]]).join(), ['$s', s0].join(), 'a loop holds the slot\'s read and the write: kept')
  is(kept([['local', s0, 'f64'], ['local', s1, 'f64']], [['local.set', s0, ['local.get', '$s']], ['loop', '$l', ['local.set', s1, ['f64.add', ['local.get', s0], ['local.get', '$x']]], ['br_if', '$l', ['f64.lt', ['local.get', s1], ['f64.const', '9']]]], ['local.get', s1]]).join(), ['$s', s1].join(), 'a loop holds the write and the read before it: the first shares, the second is kept')
  is(kept([['local', s0, 'f64']], [['loop', '$l', ['br_if', '$l', ['f64.lt', ['local.get', '$s'], ['f64.const', '0']]]], ['local.set', s0, ['f64.add', ['local.get', '$s'], ['local.get', '$x']]], ['local.get', s0]]).join(), '$s', 'a loop that ends before the write: shared')
  // the hosted compiler keeps no profile
  if (onKernel()) return
  const src = `export let f = (x) => { let s = 0\n${Array.from({ length: 10000 }, (_, i) => `s += x * ${i}`).join('\n')}\nreturn s }`
  const share = () => {
    const profile = {}, t0 = performance.now(), f = run(src, { optimize: false, profile }).f, ms = performance.now() - t0
    is(f(3), 3 * 10000 * 9999 / 2)
    return profile.totals.shareSplitSlots / ms
  }
  // a share past the bound is measured once more: a stall of the machine falls in one phase
  let part = share()
  if (!(part <= 0.1)) part = Math.min(part, share())
  ok(part <= 0.1, `the pass took ${(part * 100).toFixed(1)}% of the compile of 10,000 statements, at most a tenth`)
})

// The transformation on a body: [the parameters, the statements, the statements it leaves].
const lit = (v) => [, v]
const N = (name, k) => `${name}${T}s${k}`
const bodies = {
  'an assignment declares, the rest reads it': [['x'],
    [['=', 'x', ['*', 'x', lit(2)]], ['return', 'x']],
    [['let', ['=', N('x', 0), ['*', 'x', lit(2)]]], ['return', N('x', 0)]]],
  'a compound reads the binding before it': [['x'],
    [['let', ['=', 'a', lit(1)]], ['+=', 'a', 'x'], ['>>>=', 'a', lit(3)], ['return', 'a']],
    [['let', ['=', 'a', lit(1)]], ['let', ['=', N('a', 0), ['+', 'a', 'x']]], ['let', ['=', N('a', 1), ['>>>', N('a', 0), lit(3)]]], ['return', N('a', 1)]]],
  'a nested write assigns the binding of its place': [['x', 'c'],
    [['=', 'x', ['+', 'x', lit(1)]], ['if', 'c', ['=', 'x', lit(0)]], ['return', 'x']],
    [['let', ['=', N('x', 0), ['+', 'x', lit(1)]]], ['if', 'c', ['=', N('x', 0), lit(0)]], ['return', N('x', 0)]]],
  'a property and a key of the name stay': [['x', 'o'],
    [['=', 'x', ['.', 'o', 'x']], ['return', ['{}', [':', 'x', 'x']]]],
    [['let', ['=', N('x', 0), ['.', 'o', 'x']]], ['return', ['{}', [':', 'x', N('x', 0)]]]]],
  'a binding a closure names stays': [['x'],
    [['let', ['=', 'g', ['=>', [], 'x']]], ['=', 'x', lit(1)], ['return', ['()', 'g']]],
    null],
  'a binding of the module stays': [['x'],
    [['=', 'G', ['+', 'x', lit(1)]], ['return', 'G']],
    null],
  'a store to a member stays': [['o'],
    [['=', ['.', 'o', 'v'], lit(1)], ['return', 'o']],
    null],
}

test('split bindings: the statements it leaves', () => {
  for (const [name, [params, list, want]] of Object.entries(bodies)) {
    const body = ['{}', [';', ...list]]
    const out = splitReassigned({ body, sig: { params: params.map(p => ({ name: p })) } })
    if (want === null) is(out, body, `${name}: the body itself`)
    else is(JSON.stringify(out), JSON.stringify(['{}', [';', ...want]]), name)
  }
})

test('split bindings: statement renaming takes linear work', () => {
  for (const count of [0, 1, 128]) {
    let reads = 0
    const value = new Proxy(['[]', 'a', lit(0)], {
      get(target, key, receiver) {
        if (key === '0' || key === '1' || key === '2') reads++
        return Reflect.get(target, key, receiver)
      }
    })
    const list = [';', ['let', ['=', 'sum', lit(0)]]]
    for (let i = 0; i < count; i++) {
      const stmt = ['+=', 'sum', value]
      stmt.loc = i + 10
      list.push(stmt)
    }
    list.push(['return', 'sum'])
    const body = ['{}', list], before = JSON.stringify(body)
    reads = 0
    const out = splitReassigned({ body, sig: { params: [{ name: 'a' }] } })
    // Every assignment used to rename the whole remaining suffix: 65,792
    // reads at 128 statements. Allow a constant number of visits per node.
    ok(reads <= count * 32 + 32, `${count} reassignments: bounded traversal (${reads} reads)`)
    const want = [';', list[1]]
    for (let i = 0; i < count; i++) want.push(['let', ['=', N('sum', i), ['+', i ? N('sum', i - 1) : 'sum', value]]])
    want.push(['return', count ? N('sum', count - 1) : 'sum'])
    is(JSON.stringify(out), JSON.stringify(['{}', want]), `${count} reassignments: every RHS reads its predecessor`)
    is(JSON.stringify(body), before, `${count} reassignments: input is unchanged`)
    for (let i = 0; i < count; i++) {
      is(out[1][i + 2].loc, i + 10, 'rewritten statement retains its position')
      ok(out[1][i + 2][1][2][2] === value, 'unchanged indexed read retains its identity')
    }
  }
})

test('split bindings: repeated and changed compilations preserve effects and prior modules', () => {
  const source = count => `
    let calls = 0
    function key() { calls++; return 0 }
    export function f(x) {
      calls = 0
      const a = new Float64Array(1)
      a[0] = x
      let sum = 0
      ${'sum += a[key()];'.repeat(count)}
      return sum
    }
    export function effects() { return calls }
  `
  const retained = []
  for (const count of [0, 1, 32, 32, 7, 32]) {
    if (count === 7) throws(() => compile('export function f( {'), /./, 'a failed compile between repeated inputs')
    const m = run(source(count))
    retained.push([m, count])
    for (const x of [0, 3, -2]) {
      is(m.f(x), count * x || 0, `${count} indexed additions of ${x}`)
      is(m.effects(), count, 'each key is evaluated once, including zero work')
    }
  }
  for (const [m, count] of retained) {
    is(m.f(5), count * 5, 'an earlier module still computes its own body')
    is(m.effects(), count, 'an earlier module keeps its own effects')
  }
})

// The lists inside a body (`nested`, after the splices): [the parameters, the body, the body wanted or null for the body itself]
const s = (name, k) => `${name}${T}s${k}`
const loop = (...stmts) => ['for', ['let', ['=', 'i', lit(0)]], ['<', 'i', 'n'], ['++', 'i'], ['{}', [';', ...stmts]]]
const inside = {
  'a body that is a loop alone': [['n', 'y'],
    ['{}', [';', loop(['let', ['=', 'v', 'i']], ['=', 'v', ['+', 'v', 'y']], ['=', ['[]', 'out', 'i'], 'v'])]],
    ['{}', [';', loop(['let', ['=', 'v', 'i']], ['let', ['=', s('v', 0), ['+', 'v', 'y']]], ['=', ['[]', 'out', 'i'], s('v', 0)])]]],
  'a binding declared bare ahead of the list that alone mentions it': [['n', 'y'],
    ['{}', [';', ['let', 'o'], loop(['=', 'o', ['*', 'i', 'y']], ['=', ['[]', 'out', 'i'], 'o'])]],
    ['{}', [';', ['let', 'o'], loop(['let', ['=', s('o', 0), ['*', 'i', 'y']]], ['=', ['[]', 'out', 'i'], s('o', 0)])]]],
  'assigned twice in the list': [['n', 'y'],
    ['{}', [';', ['let', 'o'], loop(['=', 'o', 'y'], ['=', 'o', ['+', 'o', 'i']], ['=', ['[]', 'out', 'i'], 'o'])]],
    ['{}', [';', ['let', 'o'], loop(['let', ['=', s('o', 0), 'y']], ['let', ['=', s('o', 1), ['+', s('o', 0), 'i']]], ['=', ['[]', 'out', 'i'], s('o', 1)])]]],
  'read in the list ahead of its assignment': [['n', 'y'],
    ['{}', [';', ['let', 'o'], loop(['=', ['[]', 'out', 'i'], 'o'], ['=', 'o', ['*', 'i', 'y']])]],
    null],
  'assigned from itself': [['n', 'y'],
    ['{}', [';', ['let', 'o'], loop(['=', 'o', ['+', 'o', 'y']], ['=', ['[]', 'out', 'i'], 'o'])]],
    null],
  'assigned by a compound': [['n', 'y'],
    ['{}', [';', ['let', 'o'], loop(['+=', 'o', 'y'], ['=', ['[]', 'out', 'i'], 'o'])]],
    null],
  'read after the list': [['n', 'y'],
    ['{}', [';', ['let', 'o'], loop(['=', 'o', ['*', 'i', 'y']], ['=', ['[]', 'out', 'i'], 'o']), ['return', 'o']]],
    null],
  'declared with a value': [['n', 'y'],
    ['{}', [';', ['let', ['=', 'o', lit(1)]], loop(['=', 'o', ['*', 'i', 'y']], ['=', ['[]', 'out', 'i'], 'o'])]],
    null],
  'a parameter': [['n', 'y'],
    ['{}', [';', loop(['=', 'y', ['*', 'i', lit(2)]], ['=', ['[]', 'out', 'i'], 'y'])]],
    null],
  'a closure mentions it': [['n', 'y'],
    ['{}', [';', ['let', 'o'], loop(['=', 'o', ['*', 'i', 'y']], ['=', ['[]', 'out', 'i'], ['()', ['=>', [], 'o']]])]],
    null],
}

test('split bindings: the lists inside a body', () => {
  for (const [name, [params, body, want]] of Object.entries(inside)) {
    const out = splitReassigned({ body, sig: { params: params.map(p => ({ name: p })) } }, true)
    if (want === null) is(out, body, `${name}: the body itself`)
    else is(JSON.stringify(out), JSON.stringify(want), name)
  }
  const lone = inside['a body that is a loop alone'][1]
  is(splitReassigned({ body: lone, sig: { params: [{ name: 'n' }, { name: 'y' }] } }), lone, 'the function\'s own list alone: a body of one statement has none to split')
})

// A statement the pass rewrites (the declaration it makes, the ones it renames the binding in) keeps the position the parser noted (`loc`): a source map reads it.
test('split bindings: a rewritten statement keeps its source position', () => {
  const fn = parse('function f(x) { let y = x + 2; y = y * x; if (y > 5) { y = y - 1 } return y }')
  const before = fn[3].slice(1).map(st => st.loc)
  const out = splitReassigned({ body: ['{}', fn[3]], sig: { params: [{ name: 'x' }] } })
  const list = out[1]
  is(list.length, fn[3].length, 'one statement per statement')
  ok(list[2][0] === 'let' && list[2][1][1].startsWith('y'), 'the reassignment became a declaration')
  is(list.slice(1).map(st => st.loc), before, 'every statement, the declaration too, at the position of the one it stands for')
  const positioned = (n) => !Array.isArray(n) || n[0] == null || (typeof n.loc === 'number' && n.slice(1).every(positioned))
  ok(list.slice(3).every(positioned), 'the statements renamed inside keep every node\'s position')
})

// A bag's sum defaulted on the first call (`let sum = params.sum; if (sum == null) sum = 0`)
// inside the arm the `Array.isArray` version of its history makes: the join is the arm's
// binding of its own, a Number, which the per-sample loop adds without normalizing it, and
// every statement after it reads that binding (the arm's names, not the source's).
test('split bindings: a default inside a version arm splits, its later reads renamed', () => {
  const src = `const avg = (data, params) => {
      let ptr = params.ptr, mem = params.memory
      if (ptr == null) {
        if (!mem) mem = 8
        if (typeof mem === 'number') mem = new Array(mem).fill(0)
        ptr = params.ptr = 0
        params.memory = mem
      }
      const m = mem.length
      let sum = params.sum
      if (sum == null) { sum = 0; for (let j = 0; j < m; j++) sum += mem[j] }
      for (let i = 0; i < data.length; i++) { sum += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % m; data[i] = sum / m }
      params.ptr = ptr; params.sum = sum
      return data
    }
    export let f = (n, w) => { const d = new Float64Array(n); let s = 0, params
      for (let r = 0; r < 3; r++) { if (r !== 1) params = { memory: 4 }; for (let i = 0; i < n; i++) d[i] = (i * 7 % 11) - 5 + w; avg(d, params); for (let i = 0; i < n; i++) s = s * 0.5 + d[i] }
      return s + params.sum }`
  const js = oracle(src).f
  for (const optimize of levels(1, 2, 3, 'speed')) {
    const f = run(src, { optimize }).f
    for (const [n, w] of [[0, 4], [1, 1], [9, 4], [40, 16], [33, 5]]) is(f(n, w), js(n, w), `O${optimize}: n=${n} w=${w}`)
  }
  if (belowOpt(2)) return
  // the per-sample loop (the one that divides) normalizes no sum it carries
  const canonSum = (m) => m[0] === 'select' && m[1]?.[0] === 'f64.const' && m[1][1] === 'nan' && m[2]?.[0] === 'local.tee' && m[2][2]?.[0] === 'f64.add'
  let perSample = 0, normalized = 0
  probeWalk(probeParse(src, 'speed'), n => {
    if (n[0] !== 'loop') return
    let divides = false, c = 0
    probeWalk(n, m => { if (m[0] === 'f64.div') divides = true; if (canonSum(m)) c++ })
    if (divides) { perSample++; normalized += c }
  })
  ok(perSample > 0, 'the per-sample loop is there')
  is(normalized, 0, 'its sum adds raw')
})

// A guard by Array.isArray reads a binding that mixes an array with a number or a
// string apart, its loops copied behind the guard. One that is an array wherever it
// holds a value (an element of an array of arrays, a find's or a get's result) has
// nothing to read apart: the guard's miss is the missing value's TypeError, which
// the statements as written throw at the same read. Since `Array.isArray` asks the
// value where its operand may be missing the guard no longer folded, and every such
// loop was emitted twice.
test('split bindings: an array that may be missing is read as written, in one loop', () => {
  const src = `const rows = [[1, 2, 3], [4, 5, 6, 7], [8]]
    export let f = (k) => { const a = rows[k]; let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }
    export let g = (k) => { const a = rows.find(r => r.length === k); const out = []; for (let i = 0; i < a.length; i++) out.push(a[i] + 1); return out.length }
    export let h = (k) => { const a = k < 3 ? rows[k] : 5; let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }`
  const js = oracle(src)
  const threw = (fn) => { try { fn() } catch { return true } return false }
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const e = run(src, { optimize })
    for (const k of [0, 1, 2]) is(e.f(k), js.f(k), `O${optimize}: f(${k})`)
    for (const k of [1, 3, 4]) is(e.g(k), js.g(k), `O${optimize}: g(${k})`)
    for (const k of [0, 2, 3]) is(e.h(k), js.h(k), `O${optimize}: h(${k}), an array or a number`)
    ok(threw(() => e.f(5)), `O${optimize}: a row past the end has no length`)
    ok(threw(() => e.g(9)), `O${optimize}: a row not found has no length`)
  }
  if (belowOpt(2)) return
  // every eighth document copies the one before it, an element that may be missing:
  // the pass copies no loop for it (as many loops as with the bindings left whole)
  const docs = `export let f = (n) => { const docs = []; let s = 0
      for (let d = 0; d < n; d++) { const doc = []
        if (d % 8 === 7) { const prev = docs[d - 1]; for (let k = 0; k < prev.length; k++) doc.push(prev[k] + 1) }
        else { for (let k = 0; k < 3; k++) doc.push(k + d) }
        docs.push(doc) }
      for (let d = 0; d < n; d++) s += docs[d].length
      return s }`
  is(run(docs).f(20), oracle(docs).f(20), 'the documents answer')
  const loops = (optimize) => (funcWat(wat(docs, { optimize }), 'f').match(/\(loop\b/g) || []).length
  for (const level of levels(2, 'size')) is(loops(level), loops({ level, splitBindings: false }), `O${level}: no loop is copied for a row that may be missing`)
})

// A cursor the guard tests below an array's length is bounded by that array (its
// reads and stores there are inside the length, summary/index.js noteHull) only while
// the arm's statements cannot shrink the array or bind its name to another: the test
// held at the guard, and a `pop` after it left the cursor at or past the end. Each
// read there loaded what lies beside the elements (42 where Node answers 414), and a
// store there left the length as it was.
test('split bindings: a versioned cursor is bounded by an array its arm cannot shrink', () => {
  const head = `let ptr = p.ptr, mem = p.memory
    if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(7); ptr = p.ptr = 3; p.memory = mem }
    let s = 0`
  const MISS = `(x === undefined ? 100 : x)`
  const arms = {
    'a pop, then a read at the cursor': `for (let i = 0; i < data.length; i++) { if (i === 2) mem.pop(); const x = mem[ptr]; s += ${MISS} }
      return s`,
    'a length stored, then a read': `for (let i = 0; i < data.length; i++) { if (i === 2) mem.length = 1; const x = mem[ptr]; s += ${MISS} }
      return s`,
    'a length stored under a key, then a read': `for (let i = 0; i < data.length; i++) { if (i === 2) mem[key] = 1; const x = mem[ptr]; s += ${MISS} }
      return s`,
    'two pops, then a store at the cursor': `for (let i = 0; i < data.length; i++) { if (i === 1) { mem.pop(); mem.pop() } mem[ptr] = data[i] }
      return mem.length * 1000 + (mem[2] === undefined ? 500 : mem[2])`,
    'a splice, then a read': `for (let i = 0; i < data.length; i++) { if (i === 2) mem.splice(0, 2); const x = mem[ptr]; s += ${MISS} }
      return s`,
    'a callee that pops, then a read': `for (let i = 0; i < data.length; i++) { if (i === 2) drop(mem); const x = mem[ptr]; s += ${MISS} }
      return s`,
    'another array bound again, then a read of it': `for (let i = 0; i < data.length; i++) { if (i === 2) other = [1]; const x = other[ptr]; s += ${MISS} + mem[ptr] }
      return s`,
    'nothing shrinks (the control)': `for (let i = 0; i < data.length; i++) { const x = mem[ptr]; s += ${MISS}; mem[ptr] = data[i] }
      return s`,
  }
  const program = (arm) => `const drop = (a) => { a.pop() }
    const avg = (data, p, key, other) => { ${head}
      ${arm} }
    export const go = () => { const p = { memory: 4 }, d = new Float64Array([1, 2, 3, 4, 5, 6])
      const first = avg(d, p, 'length', [1, 2, 3, 4, 5]); return first * 100000 + avg(d, p, 'length', [1, 2, 3, 4, 5]) }`
  for (const [name, arm] of Object.entries(arms)) {
    const src = program(arm), want = oracle(src).go()
    for (const optimize of levels(0, 2, 3, 'size', 'speed')) is(run(src, { optimize }).go(), want, `${name} at ${optimize}`)
  }
})

// A filter's memory that is a count or an array takes a version of the loops over it for the array.
// The lists are split ahead of the inliners: a list spliced into its caller names bindings of its
// own, of whose kinds the summary knows nothing yet, so at the speed tier, where this function is
// spliced into the loop that calls it, each of its elements asked the runtime.
test('split bindings: a function spliced into its caller keeps the versions of its lists', () => {
  const src = `const avg = (data, p) => {
      let ptr = p.ptr, mem = p.memory
      if (ptr == null) { if (!mem) mem = 8; if (typeof mem === 'number') mem = new Array(mem).fill(0); ptr = p.ptr = 0; p.memory = mem }
      const m = mem.length
      let s = 0
      for (let i = 0; i < data.length; i++) { s += data[i] - mem[ptr]; mem[ptr] = data[i]; ptr = (ptr + 1) % m; data[i] = s / m }
      p.ptr = ptr
      return data[data.length - 1]
    }
    export let f = (n) => {
      const p = { memory: 5 }, d = new Float64Array(64)
      for (let i = 0; i < d.length; i++) d[i] = i & 7
      let r = 0
      for (let k = 0; k < n; k++) r += avg(d, p)
      return r
    }`
  const js = oracle(src).f
  for (const optimize of levels(0, 2, 'size', 'speed')) for (const n of [0, 1, 7]) is(run(src, { optimize }).f(n), js(n), `O${optimize}: ${n} rounds`)
  if (belowOpt(2)) return
  // (the size tier copies no loop)
  for (const level of levels(2, 'speed')) {
    let quiet = 0
    probeWalk(probeParse(src, level), n => {
      if (n[0] !== 'loop') return
      const ops = {}
      for (const c of n.slice(1)) probeWalk(c, m => { ops[m[0]] = (ops[m[0]] ?? 0) + 1 })
      if (!ops.loop && !ops.call && ops['f64.div'] && ops['f64.store'] >= 2) quiet++
    })
    ok(quiet > 0, `O${level}: the loop over the samples reads and writes the memory with no call`)
  }
})

// A list keeps an empty statement where an earlier pass folded one away: a
// conditional whose test the argument's kind decides, in a function spliced into
// its caller (`if (typeof v === 'object') v.x = 'str'` called with a closure).
test('split bindings: a statement folded away is an empty statement of the list', () => {
  const programs = {
    'a closure where an object is tested for': `let sink = (v) => { if (typeof v === 'object') v.x = 'str' }
      export let f = () => { sink((a) => a + 1); return 0 }`,
    'a number and a closure through a caller': `let sink = (v) => { if (v !== null && typeof v === 'object' && !Array.isArray(v)) v.x = 'str' }
      let pass = (o) => { sink(o); return 0 }
      export let f = () => { let a = 7, b = (a) => a + 1; return pass(a) + pass(b) }`,
    'a string and a number': `let sink = (v) => { if (typeof v === 'object') v.x = 'str' }
      export let f = () => { let a = 's', b = 7; sink(a); sink(b); return typeof a + typeof b }`,
  }
  for (const [name, src] of Object.entries(programs)) {
    const want = oracle(src).f()
    for (const optimize of levels(0, 2, 3)) is(run(src, { optimize }).f(), want, `${name}, O${optimize}`)
  }
})

// The pass takes a time in the size of the body: an assignment in each of
// thousands of arms counted the body's mentions of its name by a walk of the
// whole body, a name refused for its mentions outside a list was counted again
// at each of its assignments there, each write moved every name the binding had
// gone by, and each statement asked whether a loop follows it by a walk of the
// rest (a guard list of 5,000 arms at the default level spent 53 s here). Two
// bodies of 5,000 took 9.3 s and 8.2 s, and come out the same.
test('split bindings: thousands of assignments split in a time in the body', () => {
  const n = 5000
  const guards = () => ['{}', [';', ['let', ['=', 'r', [null, 0]]],
    ['label', 'L', ['{}', [';', ...Array.from({ length: n }, (_, i) => ['if', ['===', 'x', [null, i]], [';', ['=', 'r', [null, i]], ['break', 'L']]]), ['=', 'r', [null, -1]]]]], ['return', 'r']]]
  const run = () => ['{}', [';', ['let', 'r'], ['if', 'x', [';', ...Array.from({ length: n }, (_, i) => ['=', 'r', ['+', 'r', [null, i]]]), ['return', 'r']]], ['return', 'r']]]
  for (const [name, make] of [['a guard list', guards], ['a run of writes', run]]) {
    const t0 = performance.now(), out = splitReassigned({ body: make(), sig: { params: [{ name: 'x' }] } }, true), ms = performance.now() - t0
    ok(ms < 1500, `${name} of ${n}: ${ms.toFixed(0)} ms`)
    ok(Array.isArray(out) && out[0] === '{}', `${name} stays a body`)
  }
  // a run of writes: each declares a binding the next reads, an arm writes the last
  const small = splitReassigned({ body: ['{}', [';', ['let', ['=', 's', [null, 0]]], ['=', 's', ['+', 's', 'x']], ['=', 's', ['*', 's', [null, 2]]], ['if', 'x', [';', ['=', 's', [null, 7]], ['return', 's']]], ['return', 's']]], sig: { params: [{ name: 'x' }] } }, true)
  const s0 = `s${T}s0`, s1 = `s${T}s1`
  is(JSON.stringify(small), JSON.stringify(['{}', [';', ['let', ['=', 's', [null, 0]]], ['let', ['=', s0, ['+', 's', 'x']]], ['let', ['=', s1, ['*', s0, [null, 2]]]], ['if', 'x', [';', ['=', s1, [null, 7]], ['return', s1]]], ['return', s1]]]))
})


// Each binding the split makes asks whether its initializer holds for its whole
// life (compile/analyze-scans.js hasSingleInitializer): one declaration and no
// write after it. The writes were a walk of the whole body each time, so a body
// of 10,000 lines of two writes took 18 s at the level off (2,500 took 1.9 s);
// they are the body's memo, as its census is, and take 3.2 s.
// Held by the share of the compile the analysis that asks takes (opts.profile,
// analyzeFuncs): 7.6% to 11.4% of 2.1 to 3.0 s in ten processes here, 82% of 10 to
// 12 s with the walk back (2026-11-19, at a load of 20). A bound in milliseconds
// went by the machine (CI's runner took 8.5 s of the 8 it had, where this one takes
// 3), and the time of 8,000 lines against 1,000 by the process: 8 to 18 in twelve of
// them, 32 with the walk back.
test('split bindings: a body of 8,000 lines of two writes compiles in a time in its size', () => {
  const src = `export let f = (x) => { let s = 0, t = 0\n${Array.from({ length: 8000 }, (_, i) => `s += x * ${i}; t += 1`).join('\n')}\nreturn s + t }`
  const answer = 3 * 8000 * 7999 / 2 + 8000
  // the hosted compiler keeps no profile
  if (onKernel()) { is(run(src, { optimize: false }).f(3), answer); return }
  const share = () => {
    const profile = {}, t0 = performance.now(), f = run(src, { optimize: false, profile }).f, ms = performance.now() - t0
    is(f(3), answer)
    return profile.totals.analyzeFuncs / ms
  }
  // a share past the bound is measured once more: a stall of the machine falls in one phase
  let s = share()
  if (!(s <= 1 / 3)) s = Math.min(s, share())
  ok(s <= 1 / 3, `the analysis took ${(s * 100).toFixed(0)}% of the compile, at most a third`)
})

test('split bindings: the first version of an object keeps the layout it was made with', () => {
  // The name's assignments disagree, so it names no layout, and its first version keeps the name: a raw
  // pointer, boxed again where a value of any layout is read. Another class is declared first (layout 0).
  const uses = ['JSON.stringify(s)', 'Object.keys(s).join()', 'names(s)', 'String(sum(s))', 'String(s[KEYS[n & 1]])', '("q" in s) + "" + ("a" in s)', 'String(s instanceof B)']
  const values = { call: ['make(n)', 'next(s)'], instance: ['new B(n, n + 1)', '{ p: 7, q: s.q }'], literal: ['{ p: n, q: n + 1 }', '{ z: 1, p: s.p + 9, q: 4 }'] }
  for (const [kind, [first, then]] of Object.entries(values)) {
    const src = `class A { constructor(a) { this.a = a } }
      class B { constructor(p, q) { this.p = p; this.q = q } }
      const KEYS = ['p', 'q'], make = (n) => new B(n, n + 1), next = (s) => new B(s.p + 1, s.q)
      const sum = (o) => o.a !== undefined ? -1 : o.p * 10 + o.q
      const names = (o) => { let r = ''; for (const k in o) r += k + o[k]; return r }
      export const other = () => sum(new A(3))
      ${uses.map((use, i) => `export const f${i} = (n) => { let s = ${first}; let r = ${use}; s = ${then}; for (let i = 0; i < n; i++) { r += ${use}; s = ${then} } return r + s.p }`).join('\n')}`
    const got = run(src), want = oracle(src)
    is(got.other(), want.other())
    uses.forEach((use, i) => { for (const n of [0, 5]) is(got[`f${i}`](n), want[`f${i}`](n), `${kind}, ${use}, ${n}`) })
  }
})

test('split bindings: a name read for nothing is a statement after its write', () => {
  const src = `let kept = 0
    export const text = (x) => { let s = ''; s += 'a'; s += String(x); s; return s.length }
    export const number = (x) => { let n = x * 0.5; n = n | 0; n; n = n + 0.25; n; return n }
    export const param = (x) => { x = x + 1; x; kept = x; return kept * 2 }`
  for (const optimize of levels(0, 1, 2, 'size', 'speed')) {
    const got = run(src, { optimize }), want = oracle(src)
    for (const f of ['text', 'number', 'param']) for (const x of [0, 5, -7.5]) is(got[f](x), want[f](x), `${f}(${x}) at ${optimize}`)
  }
})

test('split bindings: a closure\'s names split as a function\'s do', () => {
  const half = '(p, n) => { let s = p * 0.5; p = p >>> 1; for (; n > 0; n--) { s = s + p; p = p + 3 | 0 } return s }'
  const counts = '(p, n) => { let i, s = 0; if (n > 1) { for (i = 0; i < 9; i++) s = s * 2 + i & 1023; i = p * 0.5; s += i } return s }'
  const src = `const loops = [${half}, ${counts}]
    export const looped = (i, a) => loops[i & 1](a, i)
    const t = [(p, n) => { p |= 0; n &= 7; let s = 0; for (; n > 0; n--) { s = s + p | 0; p = p + 3 | 0 } return s }, (p, n) => { p = p >>> 1; return p + n }]
    const caught = [(p) => { p |= 0; const g = () => p; p = p + 1; return g() + p }, (p, q = () => p) => { p |= 0; return q() + p }, (p, q = p + 1) => { p |= 0; return q * p }, (p, ...r) => { p |= 0; r = r.length; return p + r }, (s) => (s = s + 1, s = s * 2, s)]
    const text = [(p) => { p = typeof p === 'string' ? p.length : p; p = p + 1; return p }]
    class A { constructor(x) { x |= 0; this.x = x } get(y) { y = y * 2; return this.x + y } }
    export const table = (i, a) => t[i & 1](a, i)
    export const held = (i, a) => caught[i](a)
    export const mixed = (i, a) => text[0]('abc') + text[0](a) + i
    export const inside = (i, a) => { const h = (x) => { x = x * 2; const k = (y) => { y = y + x; y *= 2; return y }; return k(a) + x }; let b = h(i); b += h(a); return b }
    export const method = (i, a) => new A(a).get(i)`
  for (const optimize of levels(0, 1, 2, 'size', 'speed')) {
    const got = run(src, { optimize }), want = oracle(src)
    for (const f of ['looped', 'table', 'held', 'mixed', 'inside', 'method']) for (const i of [0, 1, 2, 3, 4]) for (const a of [0, 1, -7.25, 2 ** 31, 2 ** 32 + 3, NaN, Infinity])
      is(got[f](i, a), want[f](i, a), `${f}(${i}, ${a}) at ${optimize}`)
  }
  // a parameter made a word is one register's word from there on, and each loop's counter its own
  const loops = (arrow) => innermostLoops(wat(`const t = [${arrow}, (p, n) => p + n]; export const f = (i, a, n) => t[i & 1](a, n)`, { optimize: 2 }))
  ok(loops(half).length && loops(half).every(l => !l.includes('trunc_sat')), 'no conversion in the handler\'s loop')
  ok(loops(counts).length && loops(counts).every(l => !/f64\.(?:lt|add)/.test(l)), 'no counter a Number')
})
