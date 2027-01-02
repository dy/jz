// A condition that guards a throw is one the engine does not turn round, and an arm that seldom
// runs carries a branch hint (src/optimize/cold-arms.js).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onKernel } from './_matrix.js'
import { compile, jz, oracle, wat } from './util.js'
import { compile as assemble } from 'watr'
import { coldArms, HINT } from '../src/optimize/cold-arms.js'

const g = (n) => ['local.get', n], raise = () => ['throw', '$t', ['f64.const', 7]], one = ['i32.const', 1]
const W = [0, 1, 2, 3, 7, 8, -1, -2147483648, 2147483647], L = [0n, 1n, 77n, -1n, 4294967296n, -4294967296n, 9221120237041090560n], F = [0, -0, 1, 1.5, -2, NaN, Infinity]
const i32 = (op) => [`i32.${op}`, g('$a'), g('$b')], i64 = (op) => [`i64.${op}`, g('$p'), g('$q')], f64 = (op) => [`f64.${op}`, g('$x'), g('$y')]
const ORDERS = ['eq', 'ne', 'lt_s', 'lt_u', 'le_s', 'le_u', 'gt_s', 'gt_u', 'ge_s', 'ge_u'], not = (c) => ['i32.eqz', c]
const TESTS = [
  g('$a'), not(g('$a')), not(not(g('$a'))), ['i32.and', g('$a'), ['i32.const', 6]], not(['i32.and', g('$a'), ['i32.const', 6]]), not(['i32.wrap_i64', g('$p')]),
  ...ORDERS.flatMap((op) => [i32(op), not(i32(op)), i64(op), not(i64(op))]), ['i64.eqz', g('$p')], not(['i64.eqz', g('$p')]),
  ...['eq', 'ne', 'lt', 'le', 'gt', 'ge'].flatMap((op) => [f64(op), not(f64(op))]),
  ...['i32.and', 'i32.or'].flatMap((j) => [
    [j, i32('eq'), i64('ne')], not([j, i32('eq'), i64('ne')]), not([j, not(g('$a')), i32('lt_u')]), not([j, ['i64.eqz', g('$p')], [j, i32('gt_s'), i32('ne')]]), not([j, f64('lt'), i32('eq')]), not([j, i32('eq'), f64('ge')]), not([j, g('$a'), i32('ne')])]),
]
const copy = (n) => Array.isArray(n) ? n.map(copy) : n
const PARAMS = [['param', '$a', 'i32'], ['param', '$b', 'i32'], ['param', '$p', 'i64'], ['param', '$q', 'i64'], ['param', '$x', 'f64'], ['param', '$y', 'f64']]
// (one function a test and a side: the throw where the test holds, and where it does not)
const module = () => ['module', ['tag', '$t', ['param', 'f64']], ...TESTS.flatMap((c, i) => [
  ['func', `$t${i}`, ['export', `"t${i}"`], ...PARAMS, ['result', 'i32'], ['if', copy(c), ['then', raise()]], one],
  ['func', `$e${i}`, ['export', `"e${i}"`], ...PARAMS, ['result', 'i32'], ['if', ['result', 'i32'], copy(c), ['then', one], ['else', raise()]]],
])]

test('coldArms: a guard answers what it did, and is none the engine turns round', () => {
  const before = new WebAssembly.Instance(new WebAssembly.Module(assemble(module()))).exports
  for (const hints of [false, true]) {
    const m = coldArms(module(), { hints }), after = new WebAssembly.Instance(new WebAssembly.Module(assemble(m))).exports, wrong = []
    const ask = (f, ...a) => { try { return f(...a) } catch { return 'threw' } }
    for (const name in before) for (let k = 0; k < 9 * 9; k++) {
      const at = [W[k % 9], W[k / 9 | 0], L[k % 7], L[k * 3 % 7], F[k % 7], F[k * 5 % 7]]
      if (ask(before[name], ...at) !== ask(after[name], ...at)) { wrong.push(`${name} ${JSON.stringify(TESTS[+name.slice(1)])} of ${at}`); break }
    }
    is(wrong, [], `every test, both sides${hints ? ', hinted' : ''}`)
    const floats = (c) => Array.isArray(c) && (/^f64\./.test(c[0]) || c.some(floats)), turned = []
    m.forEach((f) => { if (f[0] !== 'func') return
      const n = f.find((c) => c[0] === 'if'), t = n.findIndex((c) => c[0] === 'then'), c = n[hints ? t - 2 : t - 1]
      if (floats(c)) return
      if (n[t][1][0] !== 'throw' || c[0] === 'i32.eqz' || c[0] === 'i32.ne' || c[0] === 'i64.ne') turned.push(`${f[1]} ${JSON.stringify(c)}`) })
    is(turned, [], 'the throw is the then-arm, of a condition that stays as it is written')
  }
})

test('coldArms: an arm that ends some of its ways, or none, is no cold one', () => {
  const kept = (n, why) => { const m = ['module', ['func', '$f', ['param', '$a', 'i32'], n]], was = copy(m); is(coldArms(m, { hints: true }), was, why) }
  kept(['if', not(g('$a')), ['then', ['return']]], 'a return')
  kept(['if', not(g('$a')), ['then', ['if', g('$b'), ['then', ['return']], ['else', ['drop', one]]]]], 'a test in the arm')
  kept(['if', not(g('$a')), ['then', ['call', '$mine']]], 'a call of the program\'s own')
  kept(['if', g('$a'), ['then', ['drop', ['call', '$__ptr_offset_fwd', g('$a')]]]], 'the program\'s test in front of a rare call')
  kept(['if', not(g('$a')), ['then', ['unreachable']], ['else', ['unreachable']]], 'both sides')
  const rare = coldArms(['module', ['func', '$f', ['param', '$a', 'i32'], ['if', ['i32.eq', ['i32.load', g('$a')], ['i32.const', -1]], ['then', ['local.set', '$a', ['call', '$__ptr_offset_fwd', g('$a')]]]]]], { hints: true })[1][3]
  is(rare[2], [HINT, '"\\00"'], 'a moved pointer followed is hinted')
})

// The runtime's answer for a number past the range its machine form holds, called where the form's own test of that
// number sends it: a loop that never goes there keeps its numbers in registers across the call (a scan of digits that
// sums under a modulus took 0.58 of its time, an Apple M4, V8 14.1).
test('coldArms: a number past its machine form is the seldom arm of the form\'s own test', () => {
  const hint = (n) => { const m = coldArms(['module', ['func', '$f', ['param', '$x', 'f64'], ['param', '$y', 'f64'], ['drop', n]]], { hints: true })[1][4][1]; return m.find((c) => c[0] === HINT)?.[1] ?? null }
  const x = g('$x'), abs = ['f64.abs', x], far = ['f64.const', 2 ** 53], own = ['f64.floor', x]
  const of = (type, c, then, other) => ['if', ['result', type], c, ['then', then], ['else', other]]
  const rem = (v) => ['call', '$__rem', v, ['f64.const', 7]], word = (v) => ['call', '$__to_int32', ['i64.reinterpret_f64', v]], num = (v) => ['call', '$__to_num', ['i64.reinterpret_f64', v]]
  is(hint(of('f64', ['f64.lt', abs, far], own, rem(x))), '"\\01"', 'a remainder')
  is(hint(of('i32', ['f64.ge', abs, far], word(x), one)), '"\\00"', 'a word, past')
  is(hint(of('i32', ['f64.lt', abs, far], one, word(x))), '"\\01"', 'a word, below')
  is(hint(of('f64', ['f64.eq', x, x], x, num(x))), '"\\01"', 'a number of what is none')
  is(hint(of('f64', ['f64.lt', x, far], own, rem(x))), null, 'the program\'s own test of the number')
  is(hint(of('f64', ['f64.lt', abs, ['f64.const', 5]], own, rem(x))), null, 'the program\'s own test of its magnitude')
  is(hint(of('f64', ['f64.lt', abs, far], own, rem(g('$y')))), null, 'another number\'s remainder')
  is(hint(of('f64', ['f64.eq', x, g('$y')], own, num(x))), null, 'two numbers compared')
  is(hint(of('f64', ['f64.lt', abs, far], own, ['call', '$mine', x])), null, 'a call of the program\'s own')
})

const LIST = `
class Disk { constructor(size) { this.size = size; this.next = null } }
class Pile {
  constructor() { this.top = null; this.many = 0 }
  push(d) { if (this.top !== null && d.size >= this.top.size) throw new Error('larger'); d.next = this.top; this.top = d; this.many++ }
  pop() { const d = this.top; if (d === null) throw new Error('empty'); this.top = d.next; d.next = null; this.many--; return d }
}
export let run = (n) => {
  const a = new Pile(), b = new Pile(), seen = []
  for (let i = n; i > 0; i--) a.push(new Disk(i))
  while (a.many) { const d = a.pop(); seen[seen.length] = d.size; if (d.size % 3 === 0) b.push(new Disk(n - d.size)) }
  let s = seen.length * 1000 + b.many
  try { b.pop(); while (true) b.push(new Disk(n)) } catch (e) { s += e.message.length * 1e5 }
  try { while (true) b.pop() } catch (e) { s += e.message.length * 1e6 }
  return s
}`

// The hints a module's section holds: each the byte its offset names, and what it says.
const hintsOf = (bytes) => {
  let p = 8, code = null, meta = null, imported = 0
  const u32 = () => { let v = 0, s = 0, b; do { b = bytes[p++]; v += (b & 127) * 2 ** s; s += 7 } while (b & 128); return v }
  const text = () => { const n = u32(), s = new TextDecoder().decode(bytes.subarray(p, p + n)); p += n; return s }
  while (p < bytes.length) {
    const id = bytes[p++], size = u32(), end = p + size
    if (id === 0 && text() === 'metadata.code.branch_hint') { ok(meta == null, 'one section'); meta = p }
    if (id === 10) code = p
    p = end
  }
  if (meta == null) return null
  // ("The branch hints section should appear only once in a module, and only before the code section.":
  // github.com/WebAssembly/branch-hinting, proposals/branch-hinting/Overview.md, Design)
  ok(meta < code, 'the hints stand ahead of the code')
  imported = WebAssembly.Module.imports(new WebAssembly.Module(bytes)).filter((i) => i.kind === 'function').length
  p = code
  const bodies = []
  for (let n = u32(); n > 0; n--) { const size = u32(); bodies.push(p); p += size }
  p = meta
  const out = []
  for (let f = u32(); f > 0; f--) {
    const fn = u32()
    let last = -1
    for (let n = u32(); n > 0; n--) { const at = u32(), long = u32(); out.push(at > last && long === 1 ? [bytes[bodies[fn - imported] + at], bytes[p]] : ['out of place']); last = at; p += long }
  }
  return out
}

test('coldArms: a compiled module names its cold arms, each hint at an if, and its text names none', () => {
  const js = oracle(LIST).run(12)
  for (const optimize of levels(0, 2, true, 3, 'size', 'speed')) is(jz(LIST, { optimize }).exports.run(12), js, `answers at ${optimize}`)
  // (a module that runs code of its own as it starts is baked: its bodies are kept, the start's gone)
  const BAKED = LIST.replace('export let run', 'const first = new Pile()\nfor (let i = 9; i > 0; i--) first.push(new Disk(i))\nexport let held = () => first.pop().size * 10 + first.many\nexport let run')
  is(jz(BAKED, { optimize: 'speed' }).exports.held(), oracle(BAKED).held(), 'baked')
  // (hosted, `true` is level 2, which hints nothing: test/_env.js)
  for (const [src, opts] of [BAKED, LIST].flatMap((s) => [{ optimize: 'speed' }, { optimize: 'speed', names: true }, { optimize: { level: 'speed', snapshotInit: true } }, ...onKernel() ? [] : [{ optimize: true }]].map((o) => [s, o]))) {
    const hints = hintsOf(compile(src, opts))
    ok(hints?.length > 4, `hints at ${JSON.stringify(opts)}${src === BAKED ? ', baked' : ''}: ${hints?.length}`)
    ok(hints.every(([op, says]) => op === 0x04 && says <= 1), 'each at an if')
  }
  for (const optimize of [false, 'size']) is(hintsOf(compile(LIST, { optimize })), null, `none at ${optimize}`)
  ok(!wat(LIST, { optimize: 'speed' }).includes('branch_hint'), 'none in the text')
})
