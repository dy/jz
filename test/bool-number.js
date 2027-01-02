// A value that is a Boolean on one path and a Number on another keeps its
// identity wherever it is held: a local, a binding a closure reads or writes, a
// module binding, a parameter, an object field, an array element, a result.
// Its Booleans ride as their atoms (kind.js boolTagged, the summary's kind or,
// where the kind is open or absent, a Boolean store reaching the binding), and
// every read computes as JavaScript does: typeof, strict and loose equality,
// ToNumber (true is 1) at arithmetic and comparisons, ToString ("false", not
// "0"), JSON, truth, a store and read back, a return to the host, an argument.
// References: ECMA-262 13.13 (`&&`, `||`, `??` yield an operand unconverted),
// 13.5.3 typeof, 7.2.15 IsStrictlyEqual, 7.2.14 IsLooselyEqual, 7.1.4 ToNumber,
// 7.1.17 ToString, 25.5.2.2 SerializeJSONProperty. The expected values are
// Node's (util.js oracle).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { run, oracle, jz, compile, wat, funcWat } from './util.js'

// What each export returns of the value at `v`.
const OPS = {
  type: v => `typeof ${v}`,
  isTrue: v => `${v} === true`, isFalse: v => `${v} === false`, isOne: v => `${v} === 1`, notFalse: v => `${v} !== false`,
  eqOne: v => `${v} == 1`, eqTrue: v => `${v} == true`, eqZero: v => `${v} == 0`,
  add: v => `${v} + 1`, mul: v => `${v} * 2`, neg: v => `-${v}`, int: v => `${v} | 0`, lt: v => `${v} < 1`, ge: v => `${v} >= 1`,
  floor: v => `Math.floor(${v})`, typed: v => `new Float64Array([${v}])[0]`,
  str: v => `String(${v})`, tpl: v => '`<${' + v + '}>`', cat: v => `'x' + ${v}`, json: v => `JSON.stringify([${v}, { v: ${v} }])`,
  method: v => `(${v}).toString()`, search: v => `[true, false, 1, 0].includes(${v})`,
  truth: v => `${v} ? 'y' : 'n'`, not: v => `!${v}`, or: v => `${v} || 5`, nullish: v => `${v} ?? 5`,
  inArray: v => `typeof [${v}][0]`, inObject: v => `({ w: ${v} }).w`, ret: v => v, arg: v => `(x => typeof x)(${v})`,
}
// Where the value lives. `E` is true, false or the number n; `pre` is declared
// once per export, its names suffixed so the exports do not share them.
const E = 'k > 0 ? k > 1 : n'
const AT = {
  local: v => ({ fn: `(k, n) => { let v = ${E}; return ${v('v')} }` }),
  and: v => ({ fn: `(k, n) => { let x = n * 1, v = k > 0 && k < 9 && x; return ${v('v')} }` }),
  paths: v => ({ fn: `(k, n) => { let v; if (k > 1) v = true; else if (k > 0) v = false; else v = n; return ${v('v')} }` }),
  closureRead: v => ({ fn: `(k, n) => { let v = ${E}; let g = () => ${v('v')}; return g() }` }),
  closureWrite: v => ({ fn: `(k, n) => { let v = 0; let s = () => { v = ${E} }; s(); return ${v('v')} }` }),
  module: (v, i) => ({ pre: `let m${i} = 0`, fn: `(k, n) => { m${i} = ${E}; return ${v('m' + i)} }` }),
  param: (v, i) => ({ pre: `let h${i} = (v) => ${v('v')}`, fn: `(k, n) => k > 0 ? h${i}(k > 1) : h${i}(n)` }),
  field: v => ({ fn: `(k, n) => { let o = { v: 0 }; o.v = ${E}; return ${v('o.v')} }` }),
  element: v => ({ fn: `(k, n) => { let a = [0]; a[0] = ${E}; return ${v('a[0]')} }` }),
  result: (v, i) => ({ pre: `let r${i} = (k, n) => { if (k > 0) return k > 1; return n }`, fn: `(k, n) => ${v(`r${i}(k, n)`)}` }),
  logical: v => ({ fn: `(k, n) => { let v = k > 0 ? 0 : n; v ||= k > 1; return ${v('v')} }` }),
  paramDefault: (v, i) => ({ pre: `let d${i} = (k, v = k > 1) => ${v('v')}`, fn: `(k, n) => k > 0 ? d${i}(k) : d${i}(k, n)` }),
  destructured: v => ({ fn: `(k, n) => { let { v } = { v: ${E} }; return ${v('v')} }` }),
  moduleField: (v, i) => ({ pre: `let t${i} = { v: 0 }`, fn: `(k, n) => { t${i}.v = ${E}; return ${v(`t${i}.v`)} }` }),
  paramField: (v, i) => ({ pre: `let p${i} = (v, k) => { if (k > 0) v = k > 1; let q = { w: v }; return ${v('q.w')} }`, fn: `(k, n) => p${i}(n, k)` }),
  // every call passes an integer carrier (a comparison, a literal): no i32 parameter
  paramInt: (v, i) => ({ pre: `let q${i} = (v) => { let s = 0; for (let j = 0; j < 3; j++) s += v; return [s, ${v('v')}] }`, fn: `(k, n) => k > 0 ? q${i}(k > 1) : q${i}(7)` }),
}
const ARGS = [[2, 5], [1, 5], [0, 5], [0, 0], [0, 1], [2, 0], [1, 1], [0, NaN], [0, 2.5]]

// One module per place: an export per operation.
const program = (at) => Object.entries(OPS).map(([name, op], i) => {
  const { pre, fn } = AT[at](op, i)
  return `${pre ? pre + '\n' : ''}export let ${name} = ${fn}`
}).join('\n')

for (const optimize of levels(0, 2, 3))
  for (const at of Object.keys(AT))
    test(`bool or number: held by ${at}, read like JavaScript at ${optimize}`, () => {
      const src = program(at), want = oracle(src), got = run(src, { optimize })
      for (const name of Object.keys(OPS)) for (const args of ARGS)
        is(got[name](...args), want[name](...args), `${at} ${name}(${args}) at ${optimize}`)
    })

// The same places inside closures an async factory returns: the value its
// promise settles with sits beside every other promise's value, and the
// methods run through that join (summary: a call through a mixed or unknown
// receiver reaches the closure the shapes hold under the name).
const factory = (at) => {
  const entries = Object.entries(OPS).map(([name, op], i) => AT[at](op, i))
  const pre = entries.map(e => e.pre).filter(Boolean)
  const shared = at === 'module' ? pre : []
  return `${shared.join('\n')}
let make = async () => { ${at === 'module' ? '' : pre.join('; ')}; return { ${Object.keys(OPS).map((name, i) => `${name}: ${entries[i].fn}`).join(', ')} } }
let inst = null
export let init = async () => { inst = await make(); return 1 }
${Object.keys(OPS).map(name => `export let ${name} = (k, n) => inst.${name}(k, n)`).join('\n')}`
}
for (const optimize of levels(0, 2, 3))
  test(`bool or number: in an async factory's closures, read like JavaScript at ${optimize}`, async () => {
    for (const at of ['local', 'and', 'paths', 'closureWrite', 'module', 'field']) {
      const src = factory(at), want = oracle(src), got = run(src, { optimize })
      await want.init(); await got.init()
      for (const name of Object.keys(OPS)) for (const args of ARGS)
        is(got[name](...args), want[name](...args), `async ${at} ${name}(${args}) at ${optimize}`)
    }
  })

// A Boolean alone: its own `toString`, and its number where rounding or a
// slot's arithmetic asks for one (the slot holds its atom); `includes`
// compares by SameValueZero (`[false].includes(0)` finds nothing).
test('bool or number: a Boolean alone prints its name, rounds to its number and is found only as itself', () => {
  const src = `let keep = []
export let f = (x) => { let b = x > 1, o = { a: b }; keep.push(o)
  return [b.toString(), Math.floor(b), Math.floor(o.a), o.a * 2, [x > 1 ? 1 : 0].includes(b), [false].includes(0)] }`
  for (const optimize of levels(0, 2, 3)) {
    const want = oracle(src).f, { f } = run(src, { optimize })
    for (const x of [0, 2]) is(f(x), want(x), `f(${x}) at ${optimize}`)
  }
})

// The binding stays a number where every read converts, and a Boolean where
// every store is one: the atoms cost nothing there.
// Where a round of an unrolled loop decides the test, the choice is the side it takes, held and converted as that side.
test('bool or number: a choice whose test its round decides', () => {
  const choices = ['i % 4294967296 ? c !== i : 0.5', 'i % 4294967296 && c !== i', 'i % 4294967296 || c !== i', 'i % 4294967296 ? c !== i && k : c === 1 ? true : 3']
  const src = choices.map((e, n) => `export const f${n} = (c, k) => { let r = ''; for (let i = 0; i < 3; i++) { const v = ${e}; r += [(${e}) == 1, (${e}) + 1, (${e}) * 2, typeof (${e}), \`\${${e}}\`, typeof v, v + 1] + ';' } return r }`).join('\n')
  const js = oracle(src)
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports
    for (let n = 0; n < choices.length; n++) for (const [c, k] of [[1, 2], [0, 5], [2, 0]]) is(got['f' + n](c, k), js['f' + n](c, k), `${choices[n]} at ${optimize}, c = ${c}, k = ${k}`)
  }
})

test('bool or number: a binding every read of which converts keeps the raw carrier', () => {
  const wat = compile(`export let f = (k, n) => { let v = k > 0 && n; return v * 2 + (v | 0) }`, { wat: true })
  is(/nan:0x7FF800050/.test(wat) || /nan:0x7FF800040/.test(wat), false, 'no Boolean atom in a numeric-only binding')
})

// A sum of numbers, Booleans and missing values is numeric whatever mixes
// them (a scanner's `idx += l`, `l` a predicate's true or an escape's length):
// no string can come of it, so neither ToPrimitive nor the concatenation runs.
test('bool or number: a sum of numbers, Booleans and missing values adds them as numbers', () => {
  const src = `let idx = 0
const id = c => (c >= 48 && c <= 57) || c == 36
const esc = c => c === 92 ? 6 : 0
const is = c => id(c) || c === 183 || esc(c)
export let scan = (n) => { idx = 0; let l; for (let i = 0; i < n; i++) if (l = is(i & 127)) idx += l; return idx }
const pick = i => i % 3 === 0 || (i % 5 === 0 ? null : i % 11 === 0 ? false : i & 3)
export let mix = (n) => { let s = 0.5; for (let i = 1; i < n; i++) { const b = pick(i); s = b + s; s += b } return s }
export let miss = (i) => { const b = i > 2 ? undefined : i > 1 ? null : i > 0; return [1 + b, b + 2.5] }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const want = oracle(src), got = run(src, { optimize })
    for (const n of [0, 200]) is(got.scan(n), want.scan(n), `scan(${n}) at ${optimize}`)
    is(got.mix(200), want.mix(200), `mix at ${optimize}`)
    for (const i of [0, 1, 2, 3]) is(got.miss(i), want.miss(i), `miss(${i}) at ${optimize}`)
  }
  is(/__add_slow|__str_concat/.test(compile(src, { wat: true, optimize: 'speed' })), false, 'no generic sum and no concatenation')
})

// @audio/encode-wav's header, reduced (bench/_audiojs/repro/bool-or-number.js):
// `rf64` is false, or the number `junk`, in a closure an async factory returns.
const WAV = `export default async function wav(opts) {
  let { sampleRate, bitDepth = 16, stream } = opts
  let nch = 0, chunks = [], sent = false, exact = null, known = null
  return { encode, flush, free, head }
  function encode(ch) {}
  function declared() {}
  function header(data) {
    let x = 0, junk = known == null ? 36 : 0
    let h = new Uint8Array(12 + junk + 24 + x + 8), dv = new DataView(h.buffer)
    let ch = nch || opts.channels || 1, pad = data & 1, fixed = data !== 0xFFFFFFFF
    let riff = fixed ? h.length - 8 + data + pad : 0xFFFFFFFF
    let rf64 = fixed && riff > 0xFFFFFFFF && junk
    dv.setUint32(0, rf64 ? 0x52463634 : 0x52494646)
    let off = 36 + junk
    dv.setUint32(off + 4, rf64 || data > 0xFFFFFFFF ? 0xFFFFFFFF : data, true)
    return h
  }
  function head() { return exact }
  function flush() {
    if (stream) {
      let h = sent ? null : (sent = true, header(declared()))
      let out = new Uint8Array(h.length + 1); out.set(h); return out
    }
    for (let i = 0; i < chunks.length; i++) {}
  }
  function free() {}
}`
test('bool or number: the reduced encode-wav header compiles and writes RIFF', async () => {
  compile(WAV)
  const entry = `import wav from './wav.js'
let enc = null
export let open = async () => { enc = await wav({ sampleRate: 44100, stream: true }); return 1 }
export let flush = () => [...enc.flush().slice(0, 8)]`
  const enc = await new Function(WAV.replace('export default ', '') + '\nreturn wav')()({ sampleRate: 44100, stream: true })
  const want = [...enc.flush().slice(0, 8)]
  for (const optimize of levels(0, 2, 3)) {
    const { exports } = jz(entry, { optimize, modules: { './wav.js': WAV } })
    await exports.open()
    const got = exports.flush()
    is(String.fromCharCode(...got.slice(0, 4)), 'RIFF', `RIFF at ${optimize}`)
    is(got, want, `header bytes at ${optimize}`)
  }
})

// An assignment yields the value it stored, unconverted (ECMA-262 13.15.2
// AssignmentExpression: `a = b` returns b's value): where that is a Boolean or a
// Number and the target keeps the Boolean as its atom, a test, an addition, typeof
// and a strict comparison of the assignment read the atom. kind/val-type-of.js VT['=']
// called it a Number, and `if (t = x === 3 || x & 1)` took the false arm at x = 3.
// Expected values are Node's.
test('bool or number: an assignment yields what it stored, a Boolean as itself', () => {
  const VALUES = { or: '(x === 3 || (x & 1))', ternary: '(x === 3 ? true : x & 1)' }
  // [what the module declares, what the function declares, the target]
  const TARGETS = {
    local: ['', 'let t = 7', 't'], global: ['let t = 7', '', 't'], captured: ['', 'let t = 7; const g = () => t', 't'],
    field: ['', 'const o = { p: 7 }', 'o.p'], element: ['', 'const a = [7, 8]', 'a[1]'], chained: ['', 'let t = 7, u = 8', 'u = t'],
  }
  const READS = {
    test: e => `if (${e}) return 1; return 2`, plus: e => `return ${e} + 10`, type: e => `return typeof ${e}`,
    isTrue: e => `return ${e} === true`, and: e => `return ${e} && 5`, not: e => `return !${e}`,
    loop: e => `let n = 0; while (${e}) { n++; x += 2; if (n > 3) break } return n`,
  }
  for (const [vn, value] of Object.entries(VALUES)) for (const [tn, [pre, decl, target]] of Object.entries(TARGETS)) for (const [rn, read] of Object.entries(READS)) {
    const src = `${pre}\nexport let f = (x) => { ${decl}; ${read(`(${target} = ${value})`)} }`
    const want = oracle(src)
    for (const optimize of levels(0, 2, 3)) {
      const got = jz(src, { optimize }).exports
      for (let x = 0; x < 5; x++) is(got.f(x), want.f(x), `${vn} into ${tn}, ${rn}, x = ${x} at ${optimize}`)
    }
  }
})

// A captured variable lives in a cell, a word where every value written to it is a strict
// int32 (compile/analyze-for-emit.js). Expected values are Node's.
test('bool or number: a captured variable holding an integer, then a Boolean', () => {
  const VALUES = ['(x === 3)', '!x', '(x === 3 || (x & 1))', '(x > 2 && (x & 1))', '(x === 3 || x === 1)', '((x & 2) && x === 3)', '(x === 3 ? true : 2)']
  const WRITES = { own: v => `t = ${v}`, closure: v => `const s = () => { t = ${v} }; s()`, again: v => `t = 5; t = ${v}` }
  const READS = { value: 'return t', type: 'return typeof t', closure: 'return g()', plus: 'return t + 10', test: 'return t ? 1 : 2', isTrue: 'return t === true' }
  for (const value of VALUES) for (const [wn, write] of Object.entries(WRITES)) for (const [rn, read] of Object.entries(READS)) {
    const src = `export let f = (x) => { let t = 7; const g = () => t; ${write(value)}; ${read} }`
    const want = oracle(src)
    for (const optimize of levels(0, 2)) {
      const got = jz(src, { optimize }).exports
      for (let x = 0; x < 5; x++) is(got.f(x), want.f(x), `${value} by ${wn}, ${rn}, x = ${x} at ${optimize}`)
    }
  }
})

// A field or an element keeps a Boolean as its atom, so a read of one is tested by its bits and stored into another as it
// is (src/ir/sentinels.js boolAtom); a name, in a local or a closure's cell, may hold the raw 0 or 1 of a comparison.
test('bool number: a Boolean out of a field or an element is one comparison, and no conversion where it is stored again', () => {
  const src = `class S { constructor(p, w) { this.p = p; this.w = w; this.link = null } }
    const l = []
    export let mk = (m) => { for (let i = 0; i < m; i++) l.push(new S(i % 2 === 0, i % 3 === 0)) }
    export let f = (n) => { let c = 0; for (let i = 0; i < n; i++) { const s = l[i], t = l[n - 1 - i]; if (s.p && !t.w) c++; t.p = s.w; s.w = !s.w } return c }`
  for (const optimize of levels(2, 'speed')) {
    const text = funcWat(wat(src, { optimize }), 'f')
    ok(!/__is_truthy|f64\.ne\b/.test(text), `no test of a number, at ${optimize}`)
    const want = oracle(src), got = jz(src, { optimize }).exports
    want.mk(9); got.mk(9)
    for (const n of [9, 5, 9]) is(got.f(n), want.f(n), `f(${n}) at ${optimize}`)
  }
})

test('bool number: a Boolean stored in any way answers every test of it as Node does', () => {
  const C = 'class C { constructor() { this.a = this.b = false } }\nconst o = new C()'
  const stored = {
    'a literal field': ['', 'const o = { a: x > 2, b: true }', 'o.a'], 'a store': [C, 'o.a = x > 2', 'o.a'], 'a chain': [C, 'o.a = o.b = x > 2', 'o.b'], toggled: [C, 'o.a = !o.a', 'o.a'],
    'or': [C, 'o.a = x > 2 || x < 0', 'o.a'], '||=': [C, 'o.a ||= x > 2', 'o.a'], '&&=': [C, 'o.a = true; o.a &&= x > 2', 'o.a'], 'a call': [`const big = (x) => x > 2\n${C}`, 'o.a = big(x)', 'o.a'],
    'from a closure': [C, '[x].forEach((v) => { o.a = v > 2 })', 'o.a'], 'through a captured name': [C, 'let d = false; [x].forEach((v) => { d = v > 2 }); o.a = d', 'o.a'], 'a captured name': ['', 'let d = false; [x].forEach((v) => { d = v > 2 })', 'd'],
    'pushed': ['const l = []', 'l.length = 0; l.push(x > 2)', 'l[0]'], 'a literal element': ['', 'const l = [x > 2, false]', 'l[0]'], 'filled': ['', 'const l = new Array(3).fill(x > 2)', 'l[1]'], mapped: ['', 'const l = [x, 1].map((v) => v > 2)', 'l[0]'],
    'an element stored': ['const l = [false, false]', 'l[x & 1] = x > 2', 'l[x & 1]'], 'a rest argument': ['const g = (...r) => r', 'const l = g(x > 2, false)', 'l[0]'], 'a spread': ['', 'const p = { a: x > 2 }, o = { ...p, b: false }', 'o.a'],
    'a pattern': [C, '[o.a] = [x > 2]', 'o.a'], 'one that may miss': ['', 'const l = [x > 2]', 'l[x & 3]'], 'beside null': [`class C { constructor() { this.a = null } }\nconst o = new C()`, 'if (x) o.a = x > 2', 'o.a'],
    'a test of text': [C, "o.a = /3/.test('' + x)", 'o.a'], 'Boolean()': [C, 'o.a = Boolean(x)', 'o.a'], 'a getter': ['class C { constructor() { this.v = 0 } get a() { return this.v > 2 } }\nconst o = new C()', 'o.v = x', 'o.a'],
    'a static': ['class C { static a = false }', 'C.a = x > 2', 'C.a'], nested: ['const q = { i: { a: false } }', 'q.i.a = x > 2', 'q.i.a'], 'a Map value': ['const m = new Map()', 'm.set(1, x > 2)', 'm.get(1)'], assigned: [C, 'Object.assign(o, { a: x > 2 })', 'o.a'],
    'from another field': [C, 'o.b = x > 2; o.a = o.b', 'o.a'], 'from an element': [C, 'const l = [x > 2]; o.a = l[0]', 'o.a'], 'from one that may miss': [C, 'const l = [x > 2]; o.a = l[x & 3]', 'o.a'],
  }
  const reads = (R) => [`${R} ? 1 : 0`, `!${R} ? 1 : 0`, `${R} && k ? 1 : 0`, `k > 9 || ${R} ? 1 : 0`, `(${R} || k)`, `(${R} && k)`, `(${R} ?? k)`, `${R} === true ? 1 : 0`, `typeof ${R}`, `+${R}`, `w(() => ${R})`, `loop(${R})`,
    `(() => { let c = 0; while (${R} && c < 3) c++; return c })()`]
  for (const [name, [mod, store, R]] of Object.entries(stored)) {
    const src = `${mod}\nconst w = (g) => g() ? 'y' : 'n'\nconst loop = (b) => { let c = 0; for (let i = 0; i < 4; i++) if (b) c++; return c }\nexport let f = (x, k) => { ${store}; return [${reads(R).join(', ')}] }`
    for (const optimize of levels(0, 2, 3)) {
      const want = oracle(src).f, got = jz(src, { optimize }).exports.f
      for (const a of [[3, 5], [1, 5], [0, 0], [4, 10], [3, 5]]) is(got(...a), want(...a), `${name}, ${a} at ${optimize}`)
    }
  }
})
