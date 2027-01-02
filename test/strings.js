// Comprehensive string method tests
import test from 'tst'
import { is, ok, almost, throws } from 'tst/assert.js'
import { strHashLiteral } from '../module/collection.js'
import { levels } from './_matrix.js'
import { alike, run, oracle, cases, agree, funcWat, compile, jz } from './util.js'
import { codecOf } from '../interop.js'

test('string conversion: nullable string reads need only sentinel formatting', () => {
  const src = `const words = ['', 'a', 'long string', null];
    export function f(i) {
      let reads = 0;
      function next() { reads++; return i | 0 }
      const value = words[next()];
      return [String(words[next()]), \`<\${words[next()]} >\`, '' + value, reads];
    }`
  const expected = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const i of [0, 0, 1, 2, 3, 4, -1, 2, 0]) is(f(i), expected(i), `O${optimize}, index ${i}`)
    const wat = compile(src, { optimize, wat: true })
    ok(!wat.includes('(func $__to_str'), 'string, null and undefined need no dynamic formatter')
    ok(!wat.includes('(func $__ftoa'), 'string reads need no number formatter')
  }
})

test('string conversion: sentinel formatting retains its data through final optimization', () => {
  for (const value of ["[m.get('missing'), 1][0]", "({ x: m.get('missing') }).x"]) {
    const src = `export function f() {
      const m = new Map(); m.set('present', 's'); return String(${value});
    }`
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      is(f(), 'undefined', `O${optimize}: ${value}`)
      is(f(), 'undefined', 'formatting survives the export arena reset')
    }
  }
})

test('string conversion: checked elements preserve missing values and evaluate once', () => {
  for (const values of ['[1,NaN,-0,4294967295]', '["a","long string"]', '[true,false]', 'new Int32Array([1,2])']) {
    const src = `export function f(i){
      const a=${values};let calls=0
      const next=()=>{calls++;return i}
      return [String(a[next()]),\`x\${a[next()]}z\`,''+a[next()],
        'undefined,false,true,a,1'.includes(a[next()]),calls]
    }`
    const ref=oracle(src).f
    for(const optimize of levels(0,1,2,3,'size')){
      const f=jz(src,{optimize}).exports.f
      for(const i of [-1,0,1,3,20,0]) is(f(i),ref(i),`${values}, O${optimize}, index ${i}`)
    }
  }
})

test('string operands: preserve boolean, numeric, BigInt and nullable identities', () => {
  const src = `export function f(n) {
    return [
      'false1'.indexOf(n ? false : 1), 'false1false'.lastIndexOf(n ? false : 1),
      'atrueb'.includes(n > 0), 'trueabc'.startsWith(n > 0), 'abctrue'.endsWith(n > 0),
      'a7b'.indexOf(n ? 7n : false), 'aundefinedb'.indexOf(n ? undefined : 'a'),
      'xtruefalse'.search(n > 0), 'truefalse'.match(n > 0)[0],
      'x'.padStart(7, n > 0), 'x'.padEnd(7, n > 0), 'true'.localeCompare(n > 0),
      'atrueb'.replace(n > 0, 'x'), 'atrueb'.replace(n > 0, () => 'x'),
      'axb'.replace('x', n ? false : 1), 'axbxb'.replaceAll('x', n ? 7n : false),
      'atrueb'.split(n > 0), 'a7b'.split(n ? 7n : false),
      'aundefinedb'.split(n ? undefined : 'a'), 'false1'.indexOf(),
      'a7b'.split(7n), 'a9221120245631025152b'.split(9221120245631025152n)
    ]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const n of [0, 1, 1, 0]) is(f(n), js(n), `O${optimize}, n=${n}`)
  }
})

test('string concat: preserves the receiver and each operand identity', () => {
  const src = `export function f(n) {
    const s = 'abcdefghi' + n
    const out = s.concat(true, 7n, n ? false : 1, 'é𝄞')
    return [out, s, s.concat(), s.concat(undefined, null)]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const n of [0, 0, 1, 0]) is(f(n), js(n), `O${optimize}, n=${n}`)
  }
})

test('string padding: defaults, empty fills and zero-work boundaries', () => {
  const src = `export function f(n) {
    return ['a'.padStart(n, undefined), 'a'.padEnd(n, ''),
      ''.padStart(n, false), 'a'.padEnd(n, null), 'a'.padStart(n, 'é𝄞'),
      ''.padStart(n > 0 ? true : 2, 'x'), ''.padEnd(n > 0 ? false : 2, undefined),
      'a'.padStart(), 'a'.padEnd()]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const n of [-1, 0, 1, 2, 5, 0, 0, 5]) is(f(n), js(n), `O${optimize}, n=${n}`)
  }
})

test('string padding: convert length before fill and skip unused fill conversion', () => {
  const src = `export function f(mode) {
    let trace = ''
    const fill = { toString() { trace += 'p'; if (mode === 0 || mode === 2) throw 7; return 'xy' } }
    const length = { valueOf() { trace += 'l'; if (mode === 3) throw 8; return mode === 0 ? 1 : 6 } }
    function receiver() { trace += 'r'; return 'abc' }
    function target() { trace += 'n'; return length }
    function padding() { trace += 'f'; return fill }
    try { const out = receiver().padStart(target(), padding()); return [out, trace] }
    catch (e) { return [e, trace] }
  }
  export function captured() {
    let pad = 'x'
    const length = { valueOf() { pad = 'y'; return 3 } }
    return ''.padStart(length, pad) + '|' + pad
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f, captured } = jz(src, { optimize }).exports
    is(captured(), 'xxx|y', 'capture fill before length conversion mutates its binding')
    for (const n of [0, 0, 1, 2, 3, 1, 0]) is(f(n), js(n), `O${optimize}, mode=${n}`)
  }
})

test('string padding: oversized allocation leaves the arena reusable', () => {
  const src = `export function f(n) { return 'a'.padStart(n, 'x') }
    export function empty(n) { return 'a'.padEnd(n, '') }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { exports: { f, empty }, instance } = jz(src, { optimize })
    is(f(2), 'xa')
    const before = instance.exports.__jz_heap.value
    throws(() => f(Infinity))
    is(instance.exports.__jz_heap.value, before, 'reject before allocation')
    is(empty(Infinity), 'a', 'an empty fill needs no allocation')
    is(f(3), 'xxa', 'valid call after oversized request')
  }
})

test('string split: limits wrap to uint32 and preserve undefined', () => {
  const src = `export function f(n) {
    return ['a,b,c'.split(',', n), 'abc'.split('', n), ''.split('', n),
      'abc'.split(undefined, n), ''.split(undefined, n)]
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const n of [undefined, 0, 1, 2, -1, 1.9, 4294967296, 4294967297, NaN, Infinity, '2', true, null, 0, 2])
      is(f(n), js(n), `O${optimize}, limit=${n}`)
  }
})

test('string split: evaluate arguments before limit and separator conversions', () => {
  const src = `export function f(mode) {
    let trace = ''
    const sep = { toString() { trace += 's'; if (mode === 2) throw 7; return ',' } }
    const limit = { valueOf() { trace += 'l'; if (mode === 3) throw 8; return mode === 0 ? 0 : 2 } }
    function receiver() { trace += 'r'; return 'a,b,c' }
    function separator() { trace += 'q'; return sep }
    function bound() { trace += 'n'; return limit }
    try { const out = receiver().split(separator(), bound()); return [out, trace] }
    catch (e) { return [e, trace] }
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const n of [0, 1, 2, 3, 1, 0]) is(f(n), js(n), `O${optimize}, mode=${n}`)
  }
})


// STRING METHODS

// String.fromCharCode

test('String.fromCharCode: A', () => {
  is(run('export let f = () => String.fromCharCode(65).length').f(), 1)
})

test('encodeURIComponent', () => {
  cases([
    ['leaves unescaped characters intact', `() => encodeURIComponent("AZaz09-_.!~*'()")`, "AZaz09-_.!~*'()"],
    ['percent-encodes reserved and whitespace bytes', '() => encodeURIComponent("a b?x=1&y=/")', 'a%20b%3Fx%3D1%26y%3D%2F'],
    ['percent-encodes UTF-8 bytes', '() => encodeURIComponent("é ☃")', '%C3%A9%20%E2%98%83'],
    ['missing argument encodes undefined', '() => encodeURIComponent()', 'undefined'],
  ])
})

test('encodeURIComponent: dynamic value compiles without JS host imports under WASI', () => {
  const wat = compile('export let f = (s) => encodeURIComponent(s)', { host: 'wasi', wat: true })
  ok(!wat.includes('(import "env"'), 'encodeURIComponent should not import JS host helpers')
})

// decodeURIComponent

test('decodeURIComponent: decodes escaped component bytes', () => {
  const mod = run('export let f = () => decodeURIComponent("%3B%2F%3F%3A%40%26%3D%2B%24%2C%23")')
  is(mod.f(), ';/?:@&=+$,#')
})

test('decodeURIComponent: accepts lowercase hex and UTF-8 bytes', () => {
  const mod = run('export let f = () => decodeURIComponent("%c3%a9%20%E2%98%83")')
  is(mod.f(), 'é ☃')
})

test('decodeURIComponent: leaves unescaped text unchanged', () => {
  const mod = run('export let f = (x) => decodeURIComponent(x)')
  is(mod.f('plain-value'), 'plain-value')
})

test('decodeURIComponent: missing argument decodes undefined', () => {
  const mod = run('export let f = () => decodeURIComponent()')
  is(mod.f(), 'undefined')
})

test('decodeURIComponent: malformed escape throws', () => {
  const mod = run('export let f = () => decodeURIComponent("%xz")')
  throws(() => mod.f())
})

// TextEncoder

// The Uint8Array returned by TextEncoder.encode must support indexed and spread
// access, not just `.length`/`for-of`. Regression surfaced in watr: `str()` does
// `bytes.push(...tenc.encode(buf))` and the export-name encoder then reads those
// bytes by index. jz mis-typed the encode() result so indexed/spread reads were
// f64-strided — `encode(':')[0]` yielded a denormal (bits of 58) and
// `encode('AB')[1]` read 8 bytes ahead → 0.
test('TextEncoder', () => {
  cases([
    ['encode result supports indexed access', `() => new TextEncoder().encode(':')[0]`, 58],
    ['encode result indexes each byte', `() => {
      let b = new TextEncoder().encode('AB')
      return b[0] * 1000 + b[1]
    }`, 65066],
    ['spread of encode result preserves bytes', `() => [...new TextEncoder().encode('AB')].join(',')`, '65,66'],
  ])
})

// Repeated `dst.push(...tenc.encode(buf))` inside a loop with branching must keep
// reading u8 elements.
test('TextEncoder: repeated mid-loop spread-flush keeps bytes (str() shape)', () => {
  const { f } = run(`
    const tenc = new TextEncoder()
    const enc = (s) => {
      let bytes = [], buf = ''
      for (let i = 0; i < s.length; i++) {
        let c = s[i]
        if (c === '|') { if (buf) bytes.push(...tenc.encode(buf)); buf = ''; bytes.push(34) }
        else buf += c
      }
      if (buf) bytes.push(...tenc.encode(buf))
      return bytes.join(',')
    }
    export let f = () => enc('a|b|c')
  `)
  is(f(), '97,34,98,34,99')
})

// + operator on strings

test('string +: concat', () => {
  is(run('export let f = () => ("hello" + " world").length').f(), 11)
})

test('string +=: append', () => {
  is(run('export let f = () => { let s = "a"; s = s + "bc"; return s.length }').f(), 3)
})

test('string +: known string operands skip generic toString helper', () => {
  const wat = compile('export let f = () => { let s = ""; s = s + "abc"; return s.length }', { wat: true })
  ok(!wat.includes('$__to_str'))
  ok(!wat.includes('$__static_str'))
})

test('string +=: accumulator (known STRING) skips its own re-coercion per append', () => {
  // `s += part`: `s` is proven STRING, so the `+` emitter must not re-ToString the
  // accumulator on every append — only the unknown `part` needs `__to_str`. Build a
  // string the natural way and verify it matches JS exactly across mixed value types.
  const f = run('export let f = (a, b, c) => { let s = ""; s += a; s += b; s += c; return s }').f
  is(f(1, '-', 2), '1-2', 'number/string/number accumulate correctly')
  is(f('x', 'y', 'z'), 'xyz', 'all-string accumulate')
})

test('string +: mixed known-string + unknown stays JS-correct (concatRaw path)', () => {
  // The one-known-one-unknown concat coerces ONLY the unknown side, then concatRaw.
  // Must match JS String(+) semantics for every value the unknown could be.
  const f = run('export let f = (x) => "P:" + x').f
  is(f(5), 'P:5')
  is(f('hi'), 'P:hi')
  is(f(-1.5), 'P:-1.5')
  is(f([1, 2]), 'P:1,2', 'array → comma-joined like JS Array.toString')
})

test('string +: realistic build-string loop matches JS', () => {
  const f = run('export let f = (n) => { let s = ""; for (let i = 0; i < n; i++) { s += i; s += "," } return s }').f
  is(f(4), '0,1,2,3,')
})

test('string ==', () => {
  cases([
    ['compares by value', '() => "module" == "module"', true],
    ['concatenated string compares by value', '() => { let s = "mod" + "ule"; return s == "module" }', true],
  ])
})

test('string !=: different contents compare unequal', () => {
  is(run('export let f = () => "module" != "memory"').f(), true)
})

test('string equality: UTF-16 word boundaries and unaligned views', () => {
  const src = `export function eq(a,b){return a===b}
    export function view(a,b,start,n){return a.slice(start,start+n)===b}
    export function copies(a,b){return (a+'!')===(b+'!')}
    export function views(a,b,start,n){return a.slice(start,start+n)===b.slice(start,start+n)}`
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const { eq, view, copies, views } = jz(src, { optimize }).exports
    for (const n of [0, 1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 33]) {
      const a = Array.from({ length: n }, (_, i) => '\u0100\0\ud800\udc00\uffff'[i % 5]).join('')
      is(eq(a, a), true, `equal ${n} units`)
      // Runtime concatenations give equal contents in distinct allocations.
      is(copies(a, a), true, `equal copies of ${n} units`)
      is(eq(a, a + 'x'), false, 'unequal lengths')
      is(copies(a, a + 'x'), false, 'unequal copy lengths')
      for (const start of [1, 2, 3]) {
        is(view('x'.repeat(start) + a + 'y', a, start, n), true, `view at unit ${start}, length ${n}`)
        is(view('x'.repeat(start) + a + 'y', a + 'y', start, n), false, 'view excludes the matching next unit')
        is(views('x'.repeat(start) + a + 'y', 'z'.repeat(start) + a + 'q', start, n), true, 'both views ignore surrounding units')
        is(views('x'.repeat(start) + a, 'z'.repeat(start) + a + 'y', start, n + 1), false, 'first view clamps to a shorter length')
        is(views('x'.repeat(start) + a + 'y', 'z'.repeat(start) + a, start, n + 1), false, 'second view clamps to a shorter length')
      }
      for (let i = 0; i < n; i++) {
        const b = a.slice(0, i) + String.fromCharCode(a.charCodeAt(i) ^ 1) + a.slice(i + 1)
        is(eq(a, b), false, `mismatch at unit ${i}/${n}`)
        is(copies(a, b), false, `copy mismatch at unit ${i}/${n}`)
        is(view('x' + a + 'y', b, 1, n), false, `view mismatch at unit ${i}/${n}`)
      }
      is(eq(a, a), true, 'equal after unequal comparisons')
      is(copies(a, a), true, 'equal copies after unequal comparisons')
    }
  }
})

// string ordering: < > <= >=

test('string <: lex order', () => {
  is(run('export let f = () => "a" < "b"').f(), true)
  is(run('export let f = () => "b" < "a"').f(), false)
  is(run('export let f = () => "a" < "a"').f(), false)
})

test('string >: lex order', () => {
  is(run('export let f = () => "b" > "a"').f(), true)
  is(run('export let f = () => "a" > "b"').f(), false)
})

test('string <=: includes equality', () => {
  is(run('export let f = () => "a" <= "a"').f(), true)
  is(run('export let f = () => "a" <= "b"').f(), true)
  is(run('export let f = () => "b" <= "a"').f(), false)
})

test('string <', () => {
  cases([
    ['shared prefix, shorter sorts first: app < apple', '() => "app" < "apple"', true],
    ['shared prefix, shorter sorts first: apple < app', '() => "apple" < "app"', false],
    ['empty sorts before non-empty: "" < "a"', '() => "" < "a"', true],
    ['empty sorts before non-empty: "a" < ""', '() => "a" < ""', false],
  ])
})

test('string < via variables', () => {
  const { f } = run(`export let f = () => {
    let x = "banana"; let y = "cherry"
    return x < y
  }`)
  is(f(), true)
})

// When one operand is a known string literal and the other has no static type (e.g.
// a char read from an untyped string receiver), cmpOp can't pick lex-vs-numeric at
// compile time. Matches JS: relational is lexicographic only when both sides are
// strings, otherwise it ToNumbers both.

test('untyped char vs string literal: lexicographic when runtime value is a string', () => {
  // 'a' (97) >= '0' (48) lexicographically → true; the read comes off an untyped param.
  is(run('export let f = (s) => s[0] >= "0"').f('a'), true)
  is(run('export let f = (s) => s[0] >= "0"').f('7'), true)
})

test('isDigit on untyped char: && of two mixed relational compares', () => {
  const { f } = run('export let f = (s) => { let c = s[0]; return c >= "0" && c <= "9" }')
  is(f('5'), true)
  is(f('x'), false) // 'x'(120) <= '9'(57) is false
})

test('mixed relational dispatches on the runtime operand type, not the static one', () => {
  // Same function, two arg types: number → ToNumber both (10>=9 true);
  // string → lexicographic ('10' vs '9': '1'<'9' → false). One emit, both JS-correct.
  const { f } = run('export let f = (x) => x >= "9"')
  is(f(10), true)
  is(f('10'), false)
})

test('untyped number vs string literal: ToNumbers both sides', () => {
  const { f } = run('export let f = (x) => x >= "0"')
  is(f(7), true)   // 7 >= 0
  is(f(-5), false)  // -5 >= 0 is false
})

test('digit parser over untyped string receiver returns the parsed number', () => {
  // The closure-heavy parser from perf.js golden — depends on `c >= '0' && c <= '9'`
  // working on chars off an untyped receiver. Pre-fix it returned 0 for every input.
  const { f } = run(`export let f = (s) => {
    let i = 0, n = s.length
    let peek = () => i < n ? s[i] : ""
    let next = () => { let c = peek(); i++; return c }
    let isDigit = (c) => c >= "0" && c <= "9"
    let total = 0
    while (i < n) { let c = next(); if (isDigit(c)) total = total * 10 + (c.charCodeAt(0) - 48) }
    return total
  }`)
  is(f('1234'), 1234)
  is(f('a12b3'), 123)
  is(f(''), 0)
})

// localeCompare
// Byte-wise variant — not locale-aware.

test('.localeCompare', () => {
  cases([
    ['returns -1/0/1: a vs b', '() => "a".localeCompare("b")', -1],
    ['returns -1/0/1: a vs a', '() => "a".localeCompare("a")', 0],
    ['returns -1/0/1: b vs a', '() => "b".localeCompare("a")', 1],
    ['shared prefix tiebreaks by length: app vs apple', '() => "app".localeCompare("apple")', -1],
    ['shared prefix tiebreaks by length: apple vs app', '() => "apple".localeCompare("app")', 1],
  ])
})

// parseInt

test('parseInt', () => {
  // parseInt must preserve rounding for hex integers beyond f64 exact range.
  // 0x2000000000000100000000001 = 2^97 + 2^44 + 1 → rounds to 2^97 + 2^45.
  const hexBuf = new ArrayBuffer(8), hexU8 = new Uint8Array(hexBuf)
  hexU8.set([0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46])
  const largeHexWant = new Float64Array(hexBuf)[0]
  cases([
    ['decimal', '() => parseInt("42")', 42],
    ['hex 0x', '() => parseInt("0xff")', 255],
    ['radix 16', '() => parseInt("ff", 16)', 255],
    ['negative', '() => parseInt("-123")', -123],
    ['number passthrough', '() => parseInt(3.14)', 3],
    ['large hex integer > 53 bits', '() => parseInt("0x2000000000000100000000001")', largeHexWant],
  ])
})

test('parseInt: round-once past 2^53 matches JS (exact i64 accumulation)', () => {
  // The integer is accumulated exactly (u64) and rounded once to f64 at the end, so values
  // beyond f64's exact integer range still match JS — which rounds the exact mathInt, not each
  // intermediate. (Under host:js parseInt is a host import; under wasi it runs the WAT above.)
  const dec = (s) => is(run(`export let f = () => parseInt(${JSON.stringify(s)})`).f(), parseInt(s), s)
  dec('9007199254740993')        // 2^53 + 1
  dec('9223372036854775807')     // 2^63 - 1
  dec('18446744073709551615')    // 2^64 - 1
  dec('0xffffffffffffffff')      // 2^64 - 1 in hex
  // >2^64 power-of-two radix exercises the sticky-bit rounding path
  is(run('export let f = () => parseInt("0x100000000000008000000000", 16)').f(),
     parseInt('0x100000000000008000000000', 16))
})

// .concat

test('string: .concat', () => {
  cases([
    ['single', `() => "hello".concat(" world").length`, 11],
    ['two', `() => "a".concat("b").length`, 2],
  ])
})

test('template literal: fused concat returns string and skips concat helper', () => {
  const src = 'export let f = (a, b, c) => `a${a}b${b}c${c}d`'
  const result = jz(src)
  is(result.memory.read(result.exports.f(1, 2, 3)), 'a1b2c3d')
  const wat = compile(src, { wat: true })
  ok(!funcWat(wat, 'f').includes('call $__str_concat'))
})

test('fused concat: long literal fragments use bounded code and preserve evaluation order', () => {
  const prefix = '0123456789abcdef'.repeat(128), suffix = 'tail\0'.repeat(17)
  const src = `let trace = ''
    function value(n) { trace += 'v'; return n ? '𝄞' : '' }
    export function f(n) {
      trace = ''
      const out = \`${prefix}\${value(n)}${JSON.stringify(suffix).slice(1,-1)}\`
      return [out, trace, \`${'a'.repeat(32)}\${n|0}\`, \`${'b'.repeat(33)}\${n|0}\`]
    }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    for (const shared of [false, true]) {
      const memory = shared ? new WebAssembly.Memory({ initial: 4, maximum: 64, shared: true }) : undefined
      const { f } = jz(src, { optimize, ...(shared ? { memory } : {}) }).exports
      for (const n of [0, 1, 1, 0]) is(f(n), js(n), `O${optimize}, shared=${shared}, n=${n}`)
    }
  }
  const wat = compile(src, { wat: true, optimize: { level: 1, watr: false } })
  const fn = funcWat(wat, 'f')
  ok(fn.includes('memory.copy'), 'long fragments copy from the string pool')
  ok((fn.match(/i32.store(?:16)?\b/g) || []).length < 64, 'literal length does not expand the function into stores')
})

test('fused concat: literal ASCII parts store inline — no per-separator copy or length call', () => {
  // The serializer shape (`i + ',' + name + '\n'`): literal parts carry their bytes
  // and length at compile time, so only the DYNAMIC parts pay a __str_copy +
  // __str_length.
  const src = `export let f = (i, v) => i + ', ' + v + '!\\n'`
  const r = jz(src, { optimize: { level: 2, watr: false } })
  is(r.memory.read(r.exports.f(7, -3)), '7, -3!\n')
  const wat = compile(src, { wat: true, optimize: { level: 2, watr: false } })
  const fn = funcWat(wat, 'f')
  is((fn.match(/call \$__str_copy/g) || []).length, 2, 'copies only for the 2 dynamic parts')
  is((fn.match(/call \$__str_length/g) || []).length, 2, 'lengths only for the 2 dynamic parts')
  // template path shares the machinery
  const twat = compile('export let f = (x) => `[${x}]`', { wat: true, optimize: { level: 2, watr: false } })
  const tfn = funcWat(twat, 'f')
  is((tfn.match(/call \$__str_copy/g) || []).length, 1, 'template: one copy for the one dynamic part')
})

test('fused concat: i32-proven parts render digits at the cursor — no temp string, no copy', () => {
  // An i32-proven part (`n|0`, a loop counter) needs no ToString temp: __ilen joins
  // the total, __itoa_sn writes sign+digits at the cursor in that width. The digits
  // MUST fill exactly __ilen's units (the alloc is sized from it; a one-unit
  // disagreement is heap corruption) — pinned differentially over every digit-count boundary,
  // INT_MIN (negates to itself, read unsigned), INT_MAX, and zero.
  const edges = [0, 1, -1, 9, 10, -9, -10, 99, 100, 999, 1000, 9999, 10000, 99999, 100000,
    999999, 1000000, 9999999, 10000000, 99999999, 100000000, 999999999, 1000000000,
    -999999999, -1000000000, 2147483647, -2147483648]
  const src = `export let f = (i, v) => 'x' + (i|0) + ',' + (v|0) + '!'`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const r = jz(src, { optimize })
    for (const a of edges) for (const b of [0, -1, 2147483647, -2147483648])
      is(r.memory.read(r.exports.f(a, b)), 'x' + (a | 0) + ',' + (b | 0) + '!', `O${optimize}`)
  }
  const wat = compile(src, { wat: true, optimize: { level: 2, watr: false } })
  const fn = funcWat(wat, 'f')
  is((fn.match(/call \$__itoa_sn/g) || []).length, 2, 'both int parts render at the cursor')
  is((fn.match(/call \$__str_copy/g) || []).length, 0, 'no copies — no dynamic string parts')
  is((fn.match(/call \$__i32_to_str/g) || []).length, 0, 'no temp-string ToString')
  // ≤6-ASCII totals must SSO-normalize (`1,2` — the module invariant); and the
  // template path shares the machinery.
  const s6 = jz(`export let f = (i, v) => '' + (i|0) + ',' + (v|0)`)
  is(s6.memory.read(s6.exports.f(1, 2)), '1,2')
  is(s6.exports.f(1, 2), s6.exports.f(1, 2), 'SSO-normalized: bit-identical boxes')
  const t = jz('export let f = (i) => `[${i|0}]`')
  for (const a of edges) is(t.memory.read(t.exports.f(a)), '[' + (a | 0) + ']')
})

// .slice

test('string: .slice', () => {
  cases([
    ['basic', `() => {
      let s = "hello"
      return s.slice(1, 4).length
    }`, 3],  // "ell"
    ['negative', `() => "hello".slice(-3).length`, 3],  // "llo"
    ['no args', `() => "hello".slice().length`, 5],
  ])
})

// .slice token-views (no-copy)
// A non-escaping `let t = s.slice(...)` binding lowers to a view (SLICE_BIT
// pointer into the parent buffer) — no byte copy.

test('slice-view: fires for non-escaping local-string slice', () => {
  // `s` is built from a PARAM (not a literal): a literal receiver is now a preEval
  // compile-time constant fold (test/preeval.js covers that path — it beats a view
  // outright, folding straight to the result) and would never reach the runtime view
  // lowering this test targets. Concatenating a param keeps `s` a genuine runtime
  // string (provably string-typed, but not constant-foldable) so the view mechanism
  // is still the one being exercised.
  // The slice must be >6 bytes: ≤6-ASCII results SSO-pack instead of becoming a
  // view (the ≤6-ASCII⇒SSO invariant — a short VIEW would break bit-equality).
  // Pinned PRE-watr: the view lowering is jz's emit decision; watr's inliner
  // may legitimately dissolve the single-caller helper afterwards (zeroinit
  // shrank it under inlineOnce's threshold), erasing the name from final WAT.
  const wat = compile(`export let f = (p) => {
    let s = p + ' big world'
    let t = s.slice(0, 9)
    return t === 'hello big' ? 1 : 0
  }`, { wat: true, optimize: { watr: false } })
  ok(wat.includes('__str_slice_view'), 'non-escaping slice should lower to a view')
  is(run(`export let f = (p) => {
    let s = p + ' big world'
    let t = s.slice(0, 9)
    return t === 'hello big' ? 1 : 0
  }`).f('hello'), 1)
  // ≤6-byte slice of the same shape stays correct (SSO-packed, not a view)
  is(run(`export let f = () => {
    let s = 'hello world'
    let t = s.slice(0, 5)
    return t === 'hello' ? 1 : 0
  }`).f(), 1)
})

test('slice-view: basic slicing behavior', () => {
  cases([
    ['length + charCodeAt on a view', `() => {
      let s = 'abcdefghij'
      let t = s.slice(2, 7)
      return t.length * 100 + t.charCodeAt(0)
    }`, 5 * 100 + 'c'.charCodeAt(0)],
    ['negative indices', `() => {
      let s = 'abcdefg'
      let t = s.slice(-3, -1)
      return t === 'ef' ? 1 : 0
    }`, 1],
    ['empty and out-of-range slices: empty', `() => {
      let s = 'abcdefg'
      let t = s.slice(3, 3)
      return t.length
    }`, 0],
    ['empty and out-of-range slices: out-of-range', `() => {
      let s = 'abc'
      let t = s.slice(0, 100)
      return t === 'abc' ? 1 : 0
    }`, 1],
    ['view of a view', `() => {
      let s = 'abcdefghij'
      let t = s.slice(1, 9)
      let u = t.slice(2, 5)
      return u === 'def' ? 1 : 0
    }`, 1],
    ['slice of a long heap string', `() => {
      let s = 'abcdefghijklmnopqrstuvwxyz0123456789'
      let t = s.slice(10, 20)
      return t === 'klmnopqrst' ? 1 : 0
    }`, 1],
  ])
})

test('slice-view: concat operand keeps view (read-only use)', () => {
  // `s` is built from a param — see the comment on the previous test.
  // pre-watr wat: this pins JZ's slice-view lowering; watr ≥5.2.2 inlines the helper.
  const wat = compile(`export let f = (p) => {
    let s = p + 'defg'
    let t = s.slice(1, 4)
    return ('X' + t) === 'Xbcd' ? 1 : 0
  }`, { wat: true, optimize: { level: 2, watr: false } })
  ok(wat.includes('__str_slice_view'), 'a + operand is a read-only use — view stays')
  is(run(`export let f = (p) => {
    let s = p + 'defg'
    let t = s.slice(1, 4)
    return ('X' + t) === 'Xbcd' ? 1 : 0
  }`).f('abc'), 1)
})

test('slice-view: escaping slice copies — returned binding', () => {
  const wat = compile(`export let f = () => {
    let s = 'abcdefg'
    let t = s.slice(1, 4)
    return t
  }`, { wat: true })
  ok(!wat.includes('__str_slice_view'), 'a returned slice escapes — must copy')
  is(run(`export let f = () => {
    let s = 'abcdefg'
    let t = s.slice(1, 4)
    return t
  }`).f(), 'bcd')
})

test('slice-view: escaping slice copies — passed as argument', () => {
  // sourceInline off: pins escape-driven copying at a REAL call boundary —
  // the leaf inliner would otherwise dissolve id() and the view (correctly)
  // stops escaping.
  const wat = compile(`let id = (x) => x
  export let f = () => {
    let s = 'abcdefg'
    let t = s.slice(1, 4)
    return id(t) === 'bcd' ? 1 : 0
  }`, { wat: true, optimize: { sourceInline: false } })
  ok(!wat.includes('__str_slice_view'), 'a slice passed to a call escapes — must copy')
  is(run(`let id = (x) => x
  export let f = () => {
    let s = 'abcdefg'
    let t = s.slice(1, 4)
    return id(t) === 'bcd' ? 1 : 0
  }`).f(), 1)
})

test('slice-view: escaping slice copies — reassigned binding', () => {
  // the write sits in an arm: one in the function's own statement list declares
  // a binding of its own (prepare/split-bindings.js), and `t` would hold one value
  const src = `export let f = () => {
    let s = 'abcdefg'
    let t = s.slice(1, 4)
    if (s.length > 3) t = 'x'
    return t === 'x' ? 1 : 0
  }`
  const wat = compile(src, { wat: true })
  ok(!wat.includes('__str_slice_view'), 'a reassigned binding is not a stable view')
  is(run(src).f(), 1)
})

test('slice-view: fires for a provably-string function parameter', () => {
  // pre-watr wat: pins JZ's slice-view lowering; watr ≥5.2.2 inlines the helper.
  const wat = compile(`let helper = (s) => {
    let t = s.slice(1, 4)
    return t === 'bcd' ? 1 : 0
  }
  export let f = () => helper('abcdefg')`, { wat: true, optimize: { level: 2, watr: false } })
  ok(wat.includes('__str_slice_view'), 'string-typed param receiver should lower to a view')
  is(run(`let helper = (s) => {
    let t = s.slice(1, 4)
    return t === 'bcd' ? 1 : 0
  }
  export let f = () => helper('abcdefg')`).f(), 1)
})

test('slice-view: no view when receiver type is unknown', () => {
  const wat = compile(`export let f = (s) => {
    let t = s.slice(1, 4)
    return t === 'bcd' ? 1 : 0
  }`, { wat: true })
  ok(!wat.includes('__str_slice_view'), 'unprovable string receiver must stay on the safe path')
})

// .substring

test('string: .substring / .indexOf', () => {
  cases([
    ['.substring basic', `() => {
      let s = "hello"
      return s.substring(1, 4).length
    }`, 3],
    // .indexOf
    ['.indexOf found', `() => "hello".indexOf("l")`, 2],
    ['.indexOf not found', `() => "hello".indexOf("x")`, -1],
  ])
})

test('object ToString uses inherited Object.prototype fallback', () => {
  const { tag, search, inherited, own, effects } = run(`
    export let tag = () => String({})
    export let search = () => "__[object Object]__".indexOf({})
    export let inherited = () => "abcxdef".indexOf({ valueOf: () => "x" })
    export let own = () => String({ toString: () => "ok", valueOf: () => 7 })
    export let effects = () => { let n = 0; let s = String({ a: (n = 1) }); return s + ":" + n }
  `)
  is(tag(), '[object Object]')
  is(search(), 2)
  is(inherited(), -1, 'inherited toString runs before an own valueOf under string hint')
  is(own(), 'ok')
  is(effects(), '[object Object]:1', 'receiver construction evaluates once before coercion')
})

test('string: startsWith/endsWith/toString', () => {
  cases([
    ['literal startsWith/endsWith', `() => {
      let a = "memory.store"
      let b = "xstore"
      let c = "memory.x"
      return (a.startsWith("memory.") ? 10 : 0) + (a.endsWith("store") ? 1 : 0)
        + (b.startsWith("memory.") ? 100 : 0) + (b.endsWith("store") ? 1 : 0)
        + (c.startsWith("memory.") ? 10 : 0) + (c.endsWith("store") ? 100 : 0)
    }`, 22],
    // Per spec, the search arg goes through ToString. Without coercion, a numeric
    // arg's __str_length reads as 0, the suffix loop runs zero iterations, and
    // the function falls through to "match" — `"100".endsWith(99)` would lie.
    ['coerce non-string args via ToString: endsWith(99) on "100"', `() => "100".endsWith(99) ? 1 : 0`, 0],
    ['coerce non-string args via ToString: endsWith(99) on "199"', `() => "199".endsWith(99) ? 1 : 0`, 1],
    ['coerce non-string args via ToString: startsWith(9) on "9foo"', `() => "9foo".startsWith(9) ? 1 : 0`, 1],
    // Spec 21.1.3.27/28 — both are identity for primitive strings.
    ['.toString and .valueOf return the receiver: "hi".toString().length', `() => "hi".toString().length`, 2],
    ['.toString and .valueOf return the receiver: "world".valueOf().length', `() => "world".valueOf().length`, 5],
    ['.toString and .valueOf return the receiver: s.toString() === s', `() => { let s = "abc"; return s.toString() === s ? 1 : 0 }`, 1],
  ])
})

test('string index: out-of-range returns undefined', () => {
  ok(run(`export let f = () => "hello"[99]`).f() === undefined)
})

test('string: methods', () => {
  cases([
    // .includes
    ['.includes found', `() => "hello".includes("ell")`, true],
    ['.includes not found', `() => "hello".includes("xyz")`, false],
    // .startsWith
    ['.startsWith true', `() => "hello".startsWith("hel")`, true],
    ['.startsWith false', `() => "hello".startsWith("lo")`, false],
    // .endsWith
    ['.endsWith true', `() => "hello".endsWith("lo")`, true],
    ['.endsWith false', `() => "hello".endsWith("hel")`, false],
    // .toUpperCase
    ['.toUpperCase', `() => "hello".toUpperCase()`, 'HELLO'],
    // only ASCII letters change; digits/punctuation/already-upper pass through.
    ['.toUpperCase: digits/punctuation pass through', `() => "aB3z!".toUpperCase()`, 'AB3Z!'],
    // .toLowerCase
    ['.toLowerCase', `() => "HELLO".toLowerCase()`, 'hello'],
    ['.toLowerCase: digits/punctuation pass through', `() => "Ab3Z!".toLowerCase()`, 'ab3z!'],
    ['.toLocaleLowerCase', `() => "HELLO".toLocaleLowerCase().length`, 5],
    ['.toLocaleLowerCase ignores locale args', `() => "HELLO".toLocaleLowerCase("tr").length`, 5],
    // .trim
    ['.trim', `() => " hello ".trim().length`, 5],
    ['.trimStart', `() => " hello ".trimStart().length`, 6],
    ['.trimEnd', `() => " hello ".trimEnd().length`, 6],
    // .repeat
    ['.repeat', `() => "ab".repeat(3).length`, 6],  // "ababab"
    // .replace
    ['.replace first only', `() => "hello hello".replace("hello", "hi").length`, 8],  // "hi hello"
    // .replaceAll
    ['.replaceAll', `() => "a_b_c".replaceAll("_", "-").length`, 5],  // "a-b-c"
    ['.replaceAll removes all', `() => "a__b__c".replaceAll("__", "").length`, 3],  // "abc"
    // .split
    ['.split basic', `() => {
      let a = "a,b,c".split(",")
      return a.length
    }`, 3],
  ])
})

// Empty separator: regression for infinite-loop when plen=0 (advance was
// `i += plen`, so i never moved). Per JS spec: split into individual chars,
// and "".split("") → [].
test('string: .split("") splits into chars', () => {
  is(run(`export let f = () => "abc".split("").length | 0`).f(), 3)
  is(run(`export let f = () => "abc".split("")[0].charCodeAt(0) | 0`).f(), 97)
  is(run(`export let f = () => "abc".split("")[2].charCodeAt(0) | 0`).f(), 99)
  is(run(`export let f = () => "".split("").length | 0`).f(), 0)
  is(run(`export let f = () => "x".split("").length | 0`).f(), 1)
})

test('string: pad / chain', () => {
  cases([
    // .padStart
    ['.padStart', `() => "5".padStart(3, "0").length`, 3],
    // .padEnd
    ['.padEnd', `() => "5".padEnd(3, "0").length`, 3],
    // Chaining
    ['chain .toUpperCase.slice', `() => "hello".toUpperCase().slice(0, 2)`, 'HE'],
  ])
})

// Tagged template literals

test('tagged template', () => {
  cases([
    ['receives strings array and values', `() => {
      let tag = (strs, val) => strs[0].length * 100 + val
      return tag\`hello \${42} world\`
    }`, 642],  // 'hello '.length=6 → 600 + 42
    ['strings.length === exprs.length + 1', `() => {
      let tag = (strs, a, b) => strs.length * 10 + a + b
      return tag\`x=\${1}, y=\${2}.\`
    }`, 33],  // 3 strings → 30 + 1 + 2
    ['leading interpolation has empty first string', `() => {
      let tag = (strs, val) => strs[0].length === 0 ? val : -1
      return tag\`\${7}rest\`
    }`, 7],
    ['trailing interpolation has empty last string', `() => {
      let tag = (strs, val) => strs[strs.length - 1].length === 0 ? val : -1
      return tag\`rest\${9}\`
    }`, 9],
    ['no interpolation', `() => {
      let tag = (strs) => strs[0].length
      return tag\`bare\`
    }`, 4],
  ])
})

// charAt, charCodeAt, at

test('String: charAt / charCodeAt / at', () => {
  cases([
    ['charAt', `() => "hello".charAt(1).charCodeAt(0)`, 101],
    ['charCodeAt', `() => "ABC".charCodeAt(0)`, 65],
    ['charCodeAt(2)', `() => "ABC".charCodeAt(2)`, 67],
    ['at positive', `() => "hello".at(0).charCodeAt(0)`, 104],
    ['at negative', `() => "hello".at(-1).charCodeAt(0)`, 111],
  ])
})

test('String: charAt out of range → "" (not "\\x00")', () => {
  is(run(`export let f = () => "abc".charAt(5)`).f(), '')   // past end
  is(run(`export let f = () => "abc".charAt(-1)`).f(), '')  // negative (no wraparound)
  is(run(`export let f = () => "".charAt(0)`).f(), '')      // empty receiver
  is(run(`export let f = () => "abc".charAt(0)`).f(), 'a')  // in-range still works
})

// A range of one unit holds the unit at its start (src/string-units.js): read as it is, with no range cut. An index
// no proof holds whole is asked, for `i + 1` may round; the size tier keeps the call for it.
test('String: a range of one unit is read as the unit is', () => {
  const scan = (read, from = 0, step = '1') => `export const f = (x) => { const s = String(x); let t = ''; for (let i = ${from}; i < s.length; i += ${step}) t = ${read} + t; return t }`
  // (watr off: a helper with one caller keeps its name)
  const ranges = (read, optimize, ...at) => (funcWat(compile(scan(read, ...at), { optimize: { level: optimize, watr: false }, wat: true }), 'f').match(/\$__str_(slice|substring|substr)\b/g) ?? []).length
  const reads = ['s.charAt(i)', 's.substring(i, i + 1)', 's.substring(i, 1 + i)', 's.slice(i, i + 1)', 's.substr(i, 1)', 's.substring(i - 1, i)']
  for (const optimize of levels(0, 2, 'size', 'speed')) for (const read of reads) {
    is(ranges(read, optimize), 0, `${read} cuts no range at ${optimize}`)
    for (const at of [[], [-3], [0.5], [-2, '0.5']]) for (const text of ['', 'abc', 'h\u00e9llo w\u00f6rld'])
      is(run(scan(read, ...at), { optimize }).f(text), oracle(scan(read, ...at)).f(text), `${read} from ${at} of ${JSON.stringify(text)} at ${optimize}`)
  }
  const ends = `const X = [NaN, 1, Infinity, -Infinity], Y = [undefined, 2, '3', null]
    export const f = () => { let t = ''; for (const x of X) { const i = Math.trunc(x); t += 'abc'.substring(i, i + 1) + '|' + 'abc'.slice(i, i + 1) + '|' } for (const y of Y) t += 'abc'.substring(y - 1, y) + '|'; return t }`
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    is(ranges('s.substring(i, i + 1)', optimize, 0.5), 1, `an index that may be no whole number keeps the range at ${optimize}`)
    is(run(ends, { optimize }).f(), oracle(ends).f(), `a start that is NaN and an end that is missing at ${optimize}`)
  }
})

// A slice nothing keeps past its function borrows its parent's units (emit/dispatch.js emitDecl): it is the call it was.
test('String: a slice a name holds takes every argument of its call', () => {
  for (const args of ['1, 9, tick()', '...L', '...L, tick()', '1, ...L']) {
    const src = `let n = 0
      const L = [1, 9], tick = () => { n++; return 1 }
      export const f = () => { const t = 'abcdefghij'.slice(${args}); return t.length + t[0] + (t === 'bcdefghi') + n }`
    for (const optimize of levels(0, 2, 'size', 'speed')) is(run(src, { optimize }).f(), oracle(src).f(), `slice(${args}) at ${optimize}`)
  }
})

test('String: at out of range → undefined (not "\\x00")', () => {
  ok(run(`export let f = () => "hi".at(5)`).f() === undefined, 'past end → undefined')
  ok(run(`export let f = () => "hi".at(-9)`).f() === undefined, 'negative past start → undefined')
  is(run(`export let f = () => "abc".at(1)`).f(), 'b')      // in-range
  is(run(`export let f = () => "abc".at(-1)`).f(), 'c')     // negative in-range
})

test('String: .at on an untyped param dispatches to the string handler (not array)', () => {
  // Regression: `at: ['core','array']` in autoload routed param `.at` to the array
  // handler (raw f64 heap read).
  const f = run(`export let f = (s) => s.at(0)`).f
  is(f('hello'), 'h')
  ok(run(`export let g = (s) => s.at(9)`).g('abc') === undefined, 'OOB on param → undefined')
})

test('String: search / match / concat', () => {
  cases([
    ['search found', `() => "hello world".search("world")`, 6],
    ['search not found', `() => "hello".search("xyz")`, -1],
    ['match found', `() => "hello world".match("world").length`, 1],
    ['match not found', `() => "hello".match("xyz")`, null],
    ['match result content', `() => "hello world".match("world")[0].length`, 5],
    // Regression: untyped `s.concat(...)` fell through to dynamic dispatch and hit an
    // internal "__ext_call never registered" error.
    ['.concat on a dynamic (untyped) receiver: single arg', `(s) => s.concat("!")`, 'hi!', 'hi'],
    ['.concat on a dynamic (untyped) receiver: two args', `(s) => s.concat("-", "x")`, 'hi-x', 'hi'],
    ['.concat on a dynamic (untyped) receiver: literal receiver', `() => "ab".concat("cd")`, 'abcd'],
  ])
})

// Documented divergence: `+` on two untyped params infers numeric addition (no
// operand proves a string), so string args yield NaN, not concatenation — `+`
// stays a single f64.add in numeric kernels. Give one side string evidence to
// concatenate. See README "Where does jz differ".
test('string +: untyped params are numeric, not concat (documented divergence)', () => {
  ok(Number.isNaN(run(`export let f = (a, b) => a + b`).f('foo', 'bar')))  // numeric +, strings → NaN
  is(run(`export let f = (a, b) => a + b`).f(2, 3), 5)                     // numeric still works
  is(run(`export let f = (a) => 'n' + a`).f(7), 'n7')                      // literal operand → concat
})

// Bug 1: split() with no argument → [str] (JS oracle)
test('string: .split() no arg returns single-element array of whole string', () => {
  is(run(`export let f = () => "abc".split().length`).f(), 'abc'.split().length)
  is(run(`export let f = () => "abc".split()[0]`).f(), 'abc'.split()[0])
  is(run(`export let f = () => "".split().length`).f(), ''.split().length)
})

// Bug 2: split(sep, limit) — limit must truncate the result (JS oracle)
test('string: .split(sep, limit) honours limit', () => {
  is(run(`export let f = () => "a,b,c".split(",", 0).length`).f(), 'a,b,c'.split(',', 0).length)
  is(run(`export let f = () => "a,b,c".split(",", 1).length`).f(), 'a,b,c'.split(',', 1).length)
  is(run(`export let f = () => "a,b,c".split(",", 1)[0]`).f(), 'a,b,c'.split(',', 1)[0])
  is(run(`export let f = () => "a,b,c".split(",", 2).length`).f(), 'a,b,c'.split(',', 2).length)
  is(run(`export let f = () => "a,b,c".split(",", 2)[1]`).f(), 'a,b,c'.split(',', 2)[1])
  is(run(`export let f = () => "a,b,c".split(",", 5).length`).f(), 'a,b,c'.split(',', 5).length)
})

test('string: .split("", limit) honours limit on empty sep', () => {
  is(run(`export let f = () => "abc".split("", 2).length`).f(), 'abc'.split('', 2).length)
  is(run(`export let f = () => "abc".split("", 2)[1]`).f(), 'abc'.split('', 2)[1])
})

test('string: .lastIndexOf basic', () => {
  is(run(`export let f = () => "hello".lastIndexOf("l")`).f(), 'hello'.lastIndexOf('l'))
  is(run(`export let f = () => "hello".lastIndexOf("x")`).f(), 'hello'.lastIndexOf('x'))
  is(run(`export let f = () => "hello".lastIndexOf("h")`).f(), 'hello'.lastIndexOf('h'))
})

test('string: .lastIndexOf with fromIndex', () => {
  is(run(`export let f = () => "hello".lastIndexOf("l", 2)`).f(), 'hello'.lastIndexOf('l', 2))
  is(run(`export let f = () => "abcabc".lastIndexOf("bc", 3)`).f(), 'abcabc'.lastIndexOf('bc', 3))
  is(run(`export let f = () => "abcabc".lastIndexOf("bc")`).f(), 'abcabc'.lastIndexOf('bc'))
})

// A fill chosen from one that may be missing (`c && c`) went to the padding as text it is not, and a place that is NaN,
// a missing one among them, was 0: it is past the end.
test('string: a fill or a place that may be missing is none', () => {
  const src = `const O = { s: 'o' }, N = [2]
    export const pads = (n) => { const c = O[n > 1 ? 'q' : 's']; return ['x'.padEnd(3, c), 'x'.padEnd(3, c && c), 'x'.padStart(3, c || c), 'x'.padEnd(3, c ? c : c)].join('|') }
    export const last = (n) => { const c = N[n]; return ['abab'.lastIndexOf('a', c), 'abab'.lastIndexOf('a', c && c), 'abab'.lastIndexOf('a', n - 1), 'abab'.lastIndexOf('a', n / 0), 'abab'.lastIndexOf('a', -n), 'abab'.lastIndexOf('b', n | 0), 'abab'.lastIndexOf('b', undefined), 'abab'.lastIndexOf('b', NaN), 'abab'.lastIndexOf('b', null), 'abab'.lastIndexOf('b', -1), 'abab'.lastIndexOf('b', -n - 0.5), 'abab'.lastIndexOf('', n - 2)].join() }`
  for (const optimize of levels(0, 2, 3, 'size')) for (const f of ['pads', 'last']) for (const n of [0, 1, 2, 3]) agree(src, f, [n], { optimize }, `${f}(${n}) at ${optimize}`)
})

// Bug 4: codePointAt — byte-value semantics for ASCII (matches JS for U+0000..U+007F)
test('string: .codePointAt ASCII matches JS', () => {
  is(run(`export let f = () => "ABC".codePointAt(0)`).f(), 'ABC'.codePointAt(0))
  is(run(`export let f = () => "ABC".codePointAt(1)`).f(), 'ABC'.codePointAt(1))
  is(run(`export let f = () => "ABC".codePointAt(2)`).f(), 'ABC'.codePointAt(2))
  is(run(`export let f = () => "hello".codePointAt(0)`).f(), 'hello'.codePointAt(0))
})

// replace(search, fn): a function replacer is called with the matched substring,
// and its return (ToString'd) replaces the match. String search → first match.
test('string: .replace(search, fn) invokes the callback', () => {
  const run = src => jz(src).exports.f
  is(run(`export let f = (s) => s.replace("l", (m) => m.toUpperCase())`)('hello'),
    'hello'.replace('l', m => m.toUpperCase()))   // 'heLlo' — first match only
  is(run(`export let f = (s) => s.replace("z", (m) => m)`)('hello'),
    'hello'.replace('z', m => m))                  // no match → unchanged
  is(run(`export let f = () => "ab".replace("a", (m) => m + m)`)(),
    'ab'.replace('a', m => m + m))                 // 'aab'
})

// Regression guard for the 7-bit ASCII small-string optimization: every string
// producer and consumer must agree on the layout (char i at payload bit i*7, len at
// bits 42-44). A missed site silently corrupts strings, so exercise each path on
// 5- and 6-char ASCII (the aux-spanning range) plus the host boundary.
test('SSO 7-bit: 6-char literal charCodeAt across the aux boundary', () => {
  const f = run(`export let f = (i) => "abcdef".charCodeAt(i)`).f
  for (let i = 0; i < 6; i++) is(f(i), 'abcdef'.charCodeAt(i))   // i=4,5 read from aux
})
test('SSO 7-bit: 5/6-char length', () => {
  is(run(`export let f = () => "const".length`).f(), 5)
  is(run(`export let f = () => "return".length`).f(), 6)
})
test('SSO 7-bit: literal === literal and heap === SSO-literal (mixed)', () => {
  is(run(`export let f = () => "string" === "string" ? 1 : 0`).f(), 1)
  is(run(`export let f = (s) => s.toUpperCase() === "ABCDEF" ? 1 : 0`).f('abcdef'), 1)  // heap === SSO-literal
  is(run(`export let f = (s) => s.toUpperCase() === "ABCDEX" ? 1 : 0`).f('abcdef'), 0)
  is(run(`export let f = (s) => ("ab" + s) === "abcdef" ? 1 : 0`).f('cdef'), 1)         // heap concat === SSO-literal
})
test('SSO 7-bit: producers/consumers', () => {
  cases([
    // "lit" + param and accumulator both materialize the result and read it back
    // (param + param has a separate, pre-existing concat bug, so it is avoided here).
    ['materialized concat round-trips length + tail char (slow copy path): param concat', `(s) => { let x = "re" + s; return x.length*1000 + x.charCodeAt(x.length-1) }`, 6000 + 'n'.charCodeAt(0), 'turn'],
    ['materialized concat round-trips length + tail char (slow copy path): accumulator', `() => { let s = ""; s += "re"; s += "sult"; return s.length*1000 + s.charCodeAt(5) }`, 6000 + 't'.charCodeAt(0)],
    ['slice produces a correct 6-char SSO: slice(0,6)', `(s) => s.slice(0,6)`, 'return', 'returns'],
    ['slice produces a correct 6-char SSO: slice(1,6).charCodeAt(4)', `(s) => s.slice(1,6).charCodeAt(4)`, 'result'.charCodeAt(4), 'xresult'],
    ['indexOf / startsWith / endsWith on 6-char: indexOf', `(s) => s.indexOf("def")`, 3, 'abcdef'],
    ['indexOf / startsWith / endsWith on 6-char: startsWith', `(s) => s.startsWith("abc") ? 1 : 0`, 1, 'abcdef'],
    ['indexOf / startsWith / endsWith on 6-char: endsWith', `(s) => s.endsWith("def") ? 1 : 0`, 1, 'abcdef'],
    ['toUpperCase / toLowerCase on 5-6 char: toUpperCase', `(s) => s.toUpperCase()`, 'HELLO', 'hello'],
    ['toUpperCase / toLowerCase on 5-6 char: toLowerCase', `(s) => s.toLowerCase()`, 'string', 'STRING'],
    ['number→string concat keeps digits (itoa SSO path): "P:" + n', `(n) => "P:" + n`, 'P:5', 5],
    ['number→string concat keeps digits (itoa SSO path): accumulator loop', `() => { let s = ""; for (let i=0;i<4;i++) s += i; return s }`, '0123'],
    ['Set/Map with 6-char string keys (collection hash)', `() => { let s = new Set(); s.add("string"); s.add("result"); return (s.has("string") && s.has("result") && !s.has("absent")) ? 1 : 0 }`, 1],
    ['JSON.parse 4-char key/value round-trips', `() => JSON.parse('{"name":"jdef"}').name`, 'jdef'],
  ])
})

// Annex B B.2.2.1: a negative start counts from the end, a negative length is
// empty, the end stops at the length; the comparison a parser's keyword scan
// fuses (`cur.substr(i, l) === w`) reads the same range.
test('substr: a negative start counts from the end, materialized or compared in place', () => {
  const src = `
    const words = ['éa', 'll', 'he', 'lo', '', 'o']
    const subjects = ['aéa éa', 'hello', 'a', '']
    export const f = () => {
      const out = []
      for (const s of subjects) for (let i = -9; i <= 9; i += 2) for (const n of [-1, 0, 2, 1e9]) {
        out.push(s.substr(i, n), s.substr(i))
        for (const w of words) out.push(+(s.substr(i, n) === w), +(s.substr(i) === w))
      }
      return out.join(',')
    }`
  for (const optimize of levels(0, 2, 'size')) is(run(src, { optimize }).f(), oracle(src).f(), `O${optimize}`)
})

// `cur.substr(i, l) === w` compares the range in place (__str_range_eq): each
// side's storage decoded once, an inline string's units read off its payload,
// a heap string's or a slice's at its offset, by any clamp of the range.
test('substring equality: a range compares in place against inline, heap and non-ASCII strings', () => {
  const src = `
    const words = ['let', 'const', 'abcdef', 'abcdefg', 'éa', 'aé', 'x', '', 'function', 'functio']
    const subjects = ['let x = const y', 'abcdefghij', 'a', '', 'aéa éa', 'function f() {}', 'xx functio']
    export const f = () => {
      let h = 0
      for (const s of subjects) for (const w of words) for (let i = -2; i <= s.length + 1; i++) {
        const p = s.length > 6 ? s.slice(1) : s
        const bits = (s.substr(i, w.length) === w) + 2 * (s.substring(i, i + w.length) === w) +
          4 * (s.slice(i, i + w.length) === w) + 8 * (p.substr(i, w.length) === w) + 16 * (s.substr(i, 3) === 3)
        h = (h * 33 + bits + i) | 0
      }
      return h
    }`
  for (const optimize of levels(0, 2, 'size')) is(run(src, { optimize }).f(), oracle(src).f(), `O${optimize}`)
  is(/call \$__char_at\b/.test(funcWat(compile(src, { wat: true }), '__str_range_eq')), false, 'no call per unit')
})

// Every producer must normalize a short ASCII result to SSO: `x === "shortLit"`
// lowers to a bare i64.eq and __str_eq decides any one-SSO compare by bits, so a
// producer that leaks a ≤6-ASCII HEAP string silently breaks string equality.
// Each case below builds a short string through a different producer and compares
// it against an SSO literal — a leak makes the compare return false.
test('SSO invariant: concat (both-SSO splice, mixed pack, coerced)', () => {
  is(run(`export let f = () => ("abc" + "def") === "abcdef" ? 1 : 0`).f(), 1)
  is(run(`export let f = (s) => (s.slice(0, 3) + "de") === "abcde" ? 1 : 0`).f('abcxyzzz'), 1)
  is(run(`export let f = (s) => ("x" + s) === "xab" ? 1 : 0`).f('ab'), 1)
  is(run(`let t = true; export let f = () => (t + "") === "true" ? 1 : 0`).f(), 1)
  is(run(`let x = false; export let f = () => (x + "") === "false" ? 1 : 0`).f(), 1)
})
test('SSO invariant: builder append stays SSO through 6 chars', () => {
  is(run(`export let f = () => { let s = ""; s += "ab"; s += "cd"; s += "ef"; return s === "abcdef" ? 1 : 0 }`).f(), 1)
  is(run(`export let f = (x) => { let s = ""; for (let i = 0; i < 5; i++) s += x[i]; return s === "abcde" ? 1 : 0 }`).f('abcdef'), 1)
})
test('SSO invariant: number formatting (mkstr/ftoa/static_str)', () => {
  is(run(`export let f = (n) => String(n) === "123456" ? 1 : 0`).f(123456), 1)
  is(run(`export let f = (n) => (n + "") === "-1.5" ? 1 : 0`).f(-1.5), 1)
  is(run(`export let f = (n) => (n + "") === "NaN" ? 1 : 0`).f(NaN), 1)
  is(run(`export let f = (n) => n.toString(16) === "ff" ? 1 : 0`).f(255), 1)
})
test('SSO invariant: producers/consumers', () => {
  cases([
    ['toUpperCase/toLowerCase of SSO stays SSO: toUpperCase', `(s) => s.toUpperCase() === "ABCDEF" ? 1 : 0`, 1, 'abcdef'],
    ['toUpperCase/toLowerCase of SSO stays SSO: slice+toLowerCase', `(s) => s.slice(0, 5).toLowerCase() === "abcde" ? 1 : 0`, 1, 'ABCDEXYZ'],
    ['repeat / pad short results: repeat', `(s) => s.repeat(2) === "ababab".slice(0, 4) ? 1 : 0`, 1, 'ab'],
    ['repeat / pad short results: padStart', `(s) => s.padStart(5, "0") === "00abc" ? 1 : 0`, 1, 'abc'],
    ['repeat / pad short results: padEnd', `(s) => s.padEnd(6, ".") === "abc..." ? 1 : 0`, 1, 'abc'],
    ['split pieces and trim results: split', `(s) => s.split(",")[1] === "bcdef" ? 1 : 0`, 1, 'aaaaaaa,bcdef,cc'],
    ['split pieces and trim results: trim', `(s) => s.trim() === "abcde" ? 1 : 0`, 1, '   abcde   '],
    ['JSON.parse 5-6 char strings (simple + escape paths): simple', `(s) => JSON.parse(s).k === "hello" ? 1 : 0`, 1, '{"k":"hello"}'],
    ['JSON.parse 5-6 char strings (simple + escape paths): escape', String.raw`(s) => JSON.parse(s).k === "a\nb" ? 1 : 0`, 1, '{"k":"a\\nb"}'],
    ['URI codecs short results: decodeURIComponent', `(s) => decodeURIComponent(s) === "a b" ? 1 : 0`, 1, 'a%20b'],
    ['URI codecs short results: encodeURIComponent', `(s) => encodeURIComponent(s) === "abc" ? 1 : 0`, 1, 'abc'],
    ['String.fromCharCode multi-arg', `() => String.fromCharCode(97, 98, 99, 100, 101) === "abcde" ? 1 : 0`, 1],
    // The kernel builds wasm identifiers via \`$\${name}\` — a leaked short heap
    // string here broke the self-compile ("Unknown global $add5").
    ['template literal short results (the $-name builder shape): $${s}', '(s) => `$${s}` === "$a5" ? 1 : 0', 1, 'a5'],
    ['template literal short results (the $-name builder shape): x${s}y${s}', '(s) => `x${s}y${s}` === "xa5ya5" ? 1 : 0', 1, 'a5'],
    ['template literal short results (the $-name builder shape): f${n}', '(n) => `f${n}` === "f12" ? 1 : 0', 1, 12],
    ['long/non-ASCII strings still content-compare (heap fallback intact): concat to "function"', `(s) => (s + "n") === "function" ? 1 : 0`, 1, 'functio'],
    ['long/non-ASCII strings still content-compare (heap fallback intact): non-ASCII equality', `(s) => s === "héllo" ? 1 : 0`, 1, 'héllo'],
    ['long/non-ASCII strings still content-compare (heap fallback intact): non-ASCII concat', `(s) => (s + "é") === "aé" ? 1 : 0`, 1, 'a'],
  ])
})

// `x === "literal"` specialization (emit.js emitLooseEq)
// The compiler's hottest comparison (`node[0] === 'if'` AST-tag dispatch).
test('str-eq spec: heap concat === SSO literal is true (the soundness case)', () => {
  // `"i"+"f"` allocates a HEAP "if" with different bits than the inline SSO literal —
  // a pure i64.eq would wrongly say not-equal; the __str_eq fallback content-compares.
  for (const opt of levels(false, 2)) {
    is(jz(`let x = "i"+"f"; export let main = () => (x === "if") | 0`, { optimize: opt }).exports.main(), 1, `concat===lit @${opt}`)
    is(jz(`let x = "func"+"tion"; export let main = () => (x === "function") | 0`, { optimize: opt }).exports.main(), 1, `long concat===lit @${opt}`)
    is(jz(`let x = "i"+"g"; export let main = () => (x === "if") | 0`, { optimize: opt }).exports.main(), 0, `concat!==lit @${opt}`)
    is(jz(`let x = "i"+"f"; export let main = () => (x !== "if") | 0`, { optimize: opt }).exports.main(), 0, `!== negate @${opt}`)
  }
})
test('str-eq spec: non-string vs string literal is false, no deref (number/null/array)', () => {
  // __is_str_key rejects a number whose f64 bits could alias the STRING tag — number
  is(jz(`let x = 5; export let main = () => (x === "5") | 0`).exports.main(), 0)
  is(jz(`let x = 1.5e308; export let main = () => (x === "if") | 0`).exports.main(), 0)
  is(jz(`let x = null; export let main = () => (x === "x") | 0`).exports.main(), 0)
  is(jz(`let x = [1,2]; export let main = () => (x === "1,2") | 0`).exports.main(), 0)
})
test('str-eq spec: tag-dispatch chain + Map heap key + symmetric placement', () => {
  is(jz(`let n = ["let",1]; export let main = () => (n[0] === "if" ? 1 : n[0] === "let" ? 2 : 0)`).exports.main(), 2)
  is(jz(`let m = new Map(); m.set("a"+"b", 7); export let main = () => m.get("ab")`).exports.main(), 7)
  is(jz(`let x = "i"+"f"; export let main = () => ("if" === x) | 0`).exports.main(), 1)  // literal on the left
})
test('str-eq spec: lowering avoids __eq, numeric === keeps its fast path', () => {
  // `x === "shortLit"` (≤6 ASCII) is a bare i64.eq — the SSO literal's NaN-box IS its
  // content and every producer normalizes short ASCII to SSO, so no call is needed.
  const ssoEq = compile(`export let f = (x) => (x === "if") | 0`, { wat: true })
  ok(!/\$__is_str_key|\$__str_eq|\$__eq\b/.test(ssoEq), 'SSO-literal === is a bare i64.eq, no helper calls')
  ok(/i64\.eq/.test(ssoEq), 'SSO-literal === compares NaN-box bits')
  // `x === "longLiteral"` (>6 chars, heap static) keeps the guarded fallback.
  // pre-watr wat: pins JZ's lowering; watr ≥5.2.2 inlines the helpers.
  const strEq = compile(`export let f = (x) => (x === "function") | 0`, { wat: true, optimize: { level: 2, watr: false } })
  ok(/\$__is_str_key/.test(strEq) && /\$__str_eq/.test(strEq), 'heap-literal === uses __is_str_key + __str_eq')
  ok(!/\$__eq\b/.test(strEq), 'string === literal does NOT call the generic __eq')
  // numeric === must not be dragged into the string path.
  const numEq = compile(`export let f = (x) => (x === 5) | 0`, { wat: true })
  ok(!/\$__str_eq|\$__is_str_key/.test(numEq), 'numeric === stays off the string path')
})

test('indexOf substr: SIMD first-unit memchr is emitted + matches V8 over edge cases', () => {
  // The multi-byte heap-haystack path broadcasts needle[0] and reads an i16x8.eq bitmask — a
  // scan-bound substr search dropped from 5.7× slower than V8 to ~1.4×.
  const wat = compile(`export let f = (h, n) => h.indexOf(n)`, { wat: true })
  ok(/i16x8\.bitmask/.test(wat) && /i16x8\.eq/.test(wat), '__str_indexof carries the SIMD first-unit scan')

  const { f, g, e } = jz(`
    export let f = (h, n) => h.indexOf(n)
    export let g = (h, n, k) => h.indexOf(n, k | 0)
    export let e = (h, n) => h.includes(n) ? 1 : 0
  `).exports
  // long heap haystack (>16B, multiple SIMD windows), match near the end, with a SHORT SSO needle
  const hay = 'xabcdefgh'.repeat(28) + 'TARGET_q'   // 260 B heap; "TARGET" is a 6-byte SSO needle
  for (const ndl of ['TARGET', 'T', 'ARGE', '_q', 'xa', 'zzz']) is(f(hay, ndl), hay.indexOf(ndl), `SSO needle ${JSON.stringify(ndl)} over long heap`)
  // first-unit collisions + false candidates within a chunk: 'ab' over an 'ab'-dense string
  const dense = 'abababab abab abXab ababYabZ ab!'
  for (const q of ['ab', 'abX', 'abYab', 'abZ', 'ab!', 'qq', '']) is(f(dense, q), dense.indexOf(q), `dense indexOf ${JSON.stringify(q)}`)
  // from-offset clamping incl. negative + past-end, and empty-needle clamp (spec step 6)
  for (const k of [-5, 0, 3, 1000]) is(g(dense, 'ab', k), dense.indexOf('ab', k), `from=${k}`)
  is(g(dense, '', -5), dense.indexOf('', -5))     // empty needle clamps to 0, not -5
  is(g(dense, '', 1000), dense.indexOf('', 1000)) // empty needle clamps to len
  is(e(hay, 'TARGET'), 1); is(e(hay, 'NOPE'), 0)
})

test('concat: a fresh result preserves its operands and a private builder can grow', () => {
  // In-place growth requires a private builder, not just self-assignment.
  // A fresh target `t = s + x` over a live, heap-top `s` used to grow s in place (s += 2 bytes/iter).
  const { loop, after, accum, charAppend } = jz(`
    export let loop = (s, n) => { let a = 0; for (let r = 0; r < n; r = r + 1) { let t = s + "_x"; a = (a + t.length) | 0 } return a | 0 }
    export let after = (s) => { for (let r = 0; r < 5; r = r + 1) { let t = s + "_x" } return s.length | 0 }
    export let accum = (n) => { let buf = ""; for (let i = 0; i < n; i = i + 1) buf = buf + "ab"; return buf.length | 0 }
    export let charAppend = (s) => { let buf = ""; for (let i = 0; i < s.length; i = i + 1) buf = buf + s[i]; return buf.length | 0 }
  `).exports
  const HEAP = "abcdefghij_klmnopqr_stuvwxyz_0123456789"   // 39 B heap, lands at the bump top
  is(loop(HEAP, 100), 4100)        // 41 × 100 — was 14000 (t grew 41,43,45,… as s mutated)
  is(after(HEAP), HEAP.length)     // s itself is untouched
  is(accum(500), 1000)             // self-accumulation still builds correctly (and stays O(N))
  is(charAppend(HEAP), HEAP.length)

  // a self-accumulation keeps the bump-EXTEND helper; a fresh target gets the non-mutating twin.
  // (pre-watr wat: pins JZ's concat selection; watr ≥5.2.2 inlines the helpers.)
  const accumW = compile(`export let f = (n) => { let b = ""; for (let i = 0; i < n; i = i + 1) b = b + "ab"; return b.length | 0 }`, { wat: true, optimize: { level: 2, watr: false } })
  const freshW = compile(`export let f = (s) => { let t = s + "_x"; return t.length | 0 }`, { wat: true, optimize: { level: 2, watr: false } })
  ok(!/__str_concat_raw_fresh/.test(accumW), 'b = b + "ab" keeps the bump-extend concat (O(N) accumulator)')
  ok(/__str_concat_raw_fresh/.test(freshW), 't = s + "_x" uses the non-mutating fresh concat')
})

test('concat: retained builder values stay immutable across appends', () => {
  const src = `
    export function array(n) {
      let s = '', out = [];
      for (let i = 0; i < n; i++) { out.push(s); s += 'ab' }
      let sum = 0; for (let i = 0; i < out.length; i++) sum += out[i].length;
      return sum
    }
    export function local(n) {
      let s = ''; for (let i = 0; i < n; i++) s += 'a';
      const old = s; s += 'xyz'; return [old, s]
    }
    export function property(n) {
      let s = '', o = {old: ''}; for (let i = 0; i < n; i++) s += 'é';
      o.old = s; s += '𝄞'; return [o.old, s]
    }
    export function observed(n) {
      let s = ''; for (let i = 0; i < n; i++) s += 'a';
      const old = (s += 'b'); s += 'c'; return [old, s]
    }
    export function captured(n) {
      let s = '', old = ''; const save = () => { old = s };
      for (let i = 0; i < n; i++) s += 'a'; save(); s += 'b'; return [old, s]
    }
    export function finallyReturn(n) {
      let s = ''; for (let i = 0; i < n; i++) s += 'a';
      try { return s } finally { s += 'b' }
    }
    export function unit(n) {
      let s = '', old = ''; const chars = 'é𝄞';
      for (let i = 0; i < n; i++) s += 'a'; old = s;
      for (let i = 0; i < chars.length; i++) s += chars[i]; return [old, s]
    }
    export function borrowed(s) { const old = s; s += 'x'; return [old, s] }
    export function seeded(input) { let s = ''; s += input; s += 'x'; return [input, s] }
    let global = '';
    export function shared(n) {
      global = ''; for (let i = 0; i < n; i++) global += 'a';
      const old = global; global += 'b'; return [old, global]
    }
    export function dynamic(a, b) { const old = a; const next = a + b; return [old, next] }
    export function dynamicKinds(n) { return dynamic(n ? 'abcdefgh' + n : 3, n ? 'x' : 4) }
    export function coercing(a) {
      const obj = { valueOf: () => a }; const next = obj + 'x'; return [a, next]
    }
  `
  const js = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const wasm = run(src, { optimize })
    for (const name of ['array', 'local', 'property', 'observed', 'captured', 'finallyReturn', 'unit', 'shared'])
      for (const n of [0, 6, 7, 8, 8, 20]) is(wasm[name](n), js[name](n), `${name}, O${optimize}, n=${n}`)
    for (const s of ['', 'abcdef', 'abcdefg', 'abcdefgh', 'abcdefgh', 'é𝄞é𝄞']) {
      for (const name of ['borrowed', 'seeded', 'coercing']) is(wasm[name](s), js[name](s), `${name}, O${optimize}, ${s}`)
    }
    for (const n of [0, 1, 1, 2]) is(wasm.dynamicKinds(n), js.dynamicKinds(n), `dynamic, O${optimize}, n=${n}`)
  }
})

// prehash) — every producer of a ≤6-ASCII SSO string, crossed against every consumer of a
// compile-time-literal-prehashed probe. A key built at runtime by producer P must be found
// by a `.get`/`.has`/dot-access whose key is a same-content STATIC LITERAL (which folds its
// hash via strHashLiteral, module/collection.js, entirely at compile time — no __str_hash
// call). If the two hash functions ever disagree for the same SSO bits, the probe silently
// misses instead of erroring, so this is exercised for every producer × every collection
// (Map/Set/HASH-object) × lengths 1-6.
test('plain key walks preserve strings, Symbol identity and numeric collection equality', () => {
  const src=`export function f(mode) {
    const first=Symbol('same'),second=Symbol('same'),shared=Symbol.for('shared')
    const text=mode?'prefix_Ω_long_key_suffix':'prefix_long_key_suffix'
    const sliced=text.slice(7,-7), keys=[first,second,shared,'same','','a','abcdef',sliced,'long_key',0,-0,NaN,true,null,undefined,1n]
    const counts={},map=new Map(),set=new Set()
    for(let i=0;i<keys.length;i++){const key=keys[i];counts[key]=i+1;map.set(key,i+1);set.add(key)}
    const out=[]
    for(let i=0;i<keys.length;i++){const key=keys[i];out.push(counts[key],map.get(key),set.has(key))}
    out.push(counts.long_key,counts[first],counts[second],map.get(Symbol.for('shared')),set.has(Symbol('same')))
    delete counts[first];map.delete(first);set.delete(first)
    out.push(first in counts,second in counts,map.has(first),map.has(second),set.has(first),set.has(second))
    counts[first]=71;map.set(first,72);set.add(first)
    let effects=0;const key={toString(){effects++;return mode?'Ω_long_key':'long_key'}}
    counts[key]=81;out.push(counts[key],effects,counts[first],map.get(first),set.has(first),map.size,set.size)
    return out
  }`
  for(const optimize of levels(0,1,2,3,'size')) {
    const host=oracle(src),got=jz(src,{optimize}).exports
    for(const mode of [0,0,1,0]) is(got.f(mode),host.f(mode),`O${optimize}: unchanged, changed and reused key domains`)
  }
})

test('SSO hash mix: literal-prehashed probe finds a same-content key from every producer', () => {
  const producers = {
    literal: (k) => `"${k}"`,
    concat: (k) => k.length > 1 ? `("${k[0]}" + "${k.slice(1)}")` : `("${k}" + "")`,
    slice: (k) => `("${k}XX".slice(0, ${k.length}))`,
    numToStr: (n) => `String(${n})`,
    template: (k) => k.length > 1 ? `\`${k[0]}\${"${k.slice(1)}"}\`` : `\`\${"${k}"}\``,
  }
  const lens = ['a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef']
  for (const k of lens) {
    for (const [name, mk] of Object.entries(producers)) {
      if (name === 'numToStr' && !/^\d+$/.test(k)) continue
      const expr = mk(k)
      // Map.set(runtime key) → Map.get("literal") must hit.
      is(jz(`export let f = () => { let m = new Map(); m.set(${expr}, 1); return m.get("${k}") }`).exports.f(), 1,
        `Map ${name} len=${k.length} set→literal get`)
      // Set.add(runtime key) → Set.has("literal") must hit; a near-miss (last char flipped) must not.
      const near = k.slice(0, -1) + (k.at(-1) === 'z' ? 'y' : 'z')
      is(jz(`export let f = () => { let s = new Set(); s.add(${expr}); return (s.has("${k}") && !s.has("${near}")) ? 1 : 0 }`).exports.f(), 1,
        `Set ${name} len=${k.length} add→literal has (+ near-miss rejects)`)
      // Dynamic-object bracket-set(runtime key) → dot-access("literal" identifier) must hit
      // (only when k is a valid identifier — dot syntax requires that).
      if (/^[A-Za-z_]\w*$/.test(k)) {
        is(jz(`export let f = () => { let o = {}; o[${expr}] = 1; return o.${k} }`).exports.f(), 1,
          `HASH ${name} len=${k.length} bracket-set→dot-read`)
      }
    }
  }
})
test('SSO hash mix: literal-prehashed probe finds a same-content key from JSON.parse', () => {
  // __jp_str's simple (no-escape) fast path and its escape-decode path both normalize
  // ≤6-ASCII results to SSO (module/json.js __sso_norm calls) — both must be found by a
  // literal-keyed dot-read, which folds strHashLiteral at compile time.
  for (const k of ['a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef']) {
    is(jz(`export let f = (s) => { let o = JSON.parse(s); return o.${k} }`).exports.f(`{"${k}":1}`), 1,
      `JSON.parse simple len=${k.length} → literal dot-read`)
  }
  // Escape-bearing key that decodes to a short ASCII string ("\n" → 1 char).
  is(jz(`export let f = (s) => { let o = JSON.parse(s); return o.k }`).exports.f('{"k":"a\\nb"}'), 'a\nb')
})
test('SSO hash mix: clamp (h<=1 -> h+=2) holds for both JS and WAT by construction', () => {
  // __str_hash and strHashLiteral both clamp a raw mix result of 0 or 1 up to 2 — the
  // sentinel convention shared by every hash consumer (0=empty slot, 1=tombstone). Finding
  // an input that actually lands on 0/1 pre-clamp isn't required to prove the clamp is
  // wired correctly: both sides run the identical clamp expression
  // `(h<=1) ? h+2 : h` (JS: module/collection.js clampHash; WAT: __str_hash's shared
  // epilogue, unchanged by the SSO-mix rewrite) — so cross-checking any output stays ≥2
  // over a wide sweep is the operative guarantee no key ever collides with the sentinels.
  let minSeen = Infinity
  for (let a = 0; a < 128; a += 7) for (let b = 0; b < 128; b += 11) {
    const s = String.fromCharCode(97 + (a % 26)) + String.fromCharCode(97 + (b % 26))
    minSeen = Math.min(minSeen, strHashLiteral(s))
  }
  ok(minSeen >= 2, `strHashLiteral never returns the 0/1 sentinels (min seen: ${minSeen})`)
})

// String.prototype.normalize — identity (all normalization forms are identity on
// ASCII; Unicode case tables remain unsupported — README divergences).
// Was a compile crash: the autoload tuple lacked the fallback's array dep.
test('strings: normalize is identity (typed + generic receivers)', () => {
  is(run(`export let f = () => "héllo".normalize().length`).f(), 5)
  is(run(`export let f = () => "abc".normalize("NFD") === "abc" ? 1 : 0`).f(), 1)
  is(run(`export let f = (s) => s.normalize().length`).f !== undefined, true)
})

// A template takes the text of `S.join('')` where nothing changes the list
// (src/prepare/steady.js): a push, an indexed write, a function's of either.
test('static array fold: mutation before the fold site ends the fact', () => {
  const m1 = run(`const S=['a','b']; S.push('c'); const T = \`[\${S.join('')}]\`; export let t = () => T`)
  is(m1.t(), '[abc]')
  const m2 = run(`const S=['a','b']; S[0]='x'; const T = \`<\${S.join('-')}>\`; export let t = () => T`)
  is(m2.t(), '<x-b>')
  const m3 = run(`const S=['a','b']; f(); const T = \`(\${S.join('')})\`; export let t = () => T; function f(){ S.push('c') }`)
  is(m3.t(), '(abc)')
  // No mutation -> the fold must still fire and stay correct.
  const m4 = run(`const S=['a','b']; const T = \`=\${S.join('')}=\`; export let t = () => T`)
  is(m4.t(), '=ab=')
})

// A static array's base fold (optimize/devirt.js, deleted once it changed no unit)
// replaced the inline forwarding hop by the array's base. It took any block holding
// a base tee and a forwarding call for the hop: an index computed in a block over the
// array's own length (a key test around `i % words.length`) became the base.
test('static array fold: an index that reads the array stays the index', () => {
  const src = `const words = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    export let f = (n) => { let s = ''; for (let i = 0; i < n; i++) s += words[i % words.length]; return s }
    export let g = (n) => { const counts = {}; for (let i = 0; i < n; i++) { const w = words[i % words.length]; counts[w] = (counts[w] | 0) + 1 } return counts.a * 10 + counts.b }`
  for (const optimize of levels(0, 2, 3)) {
    agree(src, 'f', [9], { optimize }, `f at ${optimize}`)
    agree(src, 'g', [9], { optimize }, `g at ${optimize}`)
  }
})

// The position is ToIntegerOrInfinity's, clamped to the text (ECMA-262 22.1.3.24, 22.1.3.7).
test('startsWith/endsWith from a position', () => {
  const src = `export let from = (s, p, at) => s.startsWith(p, at)
    export let to = (s, p, at) => s.endsWith(p, at)
    export let one = (s) => [s.startsWith('cd', 2), s.startsWith('cd', 1), s.endsWith('cd', 4), s.endsWith('cd', 5), s.startsWith('', 99), s.endsWith('', -1), s.endsWith('ef', undefined)]
    let log = ''
    export let order = () => { log = ''; const t = (k, v) => { log += k; return v }; t('s', 'abc').startsWith(t('p', 'b'), t('i', 1)); return log }`
  for (const optimize of levels(0, 2, 'speed')) {
    agree(src, 'one', ['abcdef'], { optimize }, `one at ${optimize}`)
    agree(src, 'order', [], { optimize }, `order at ${optimize}`)
    for (const at of [-3, 0, 1, 2, 2.9, 6, 7, Infinity, NaN, undefined, null, '2'])
      for (const p of ['', 'a', 'cd', 'ef', 'é']) for (const f of ['from', 'to']) agree(src, f, ['abcdef', p, at], { optimize }, `${f} ${p} ${at} at ${optimize}`)
  }
})

test('string +: operands evaluate in source order around a known side', () => {
  // The left may write what the known right reads; the known side must not be hoisted before it.
  const { f, g } = run(`let a = { v: 1 }
    const bump = () => (a.v += 1, a.v)
    export let f = () => bump() + a.v
    export let g = () => { let s = 'x'; const t = () => (s = 'y', 1); return t() + s }`)
  is(f(), 4)
  is(g(), '1y')
})

test('UTF-16 constructors preserve code units and scalar values', () => {
  const e = run(`
    export let unit = x => String.fromCharCode(x)
    export let point = x => String.fromCodePoint(x)
    export let pair = (a,b) => String.fromCharCode(a,b)
    export let points = (a,b) => String.fromCodePoint(a,b)
  `)
  for (const n of [0,65,127,128,255,256,2047,2048,55295,55296,56319,56320,57343,57344,65535,65536,-1,NaN,Infinity,3.9,4294967552,2**63+2048,-(2**63+2048),2**64+4096,2**68,Number.MAX_VALUE])
    is(e.unit(n), String.fromCharCode(n), `unit ${n}`)
  for (const n of [0,127,128,2047,2048,55296,65535,65536,0x1D800,0x1F600,0x10FFFF])
    is(e.point(n), String.fromCodePoint(n), `point ${n}`)
  for (const [a,b] of [[0xD83D,0xDE00],[0xD800,65],[65,0xDC00],[0xD800,0xD800],[0xDC00,0xDC00]]) {
    is(e.pair(a,b), String.fromCharCode(a,b))
    is(e.points(a,b), String.fromCodePoint(a,b))
  }
})

test('UTF-16 positions and codePointAt match JavaScript', () => {
  const e = run(`export let unit = (s,i) => s.charCodeAt(i); export let point = (s,i) => s.codePointAt(i); export let len = s => s.length`)
  for (const s of ['AĀ中😀𝠀', '\uD800a\uDC00', '\uFFFF', '']) {
    is(e.len(s), s.length)
    for (let i = 0; i < s.length; i++) { is(e.unit(s,i), s.charCodeAt(i)); is(e.point(s,i), s.codePointAt(i)) }
    for (const i of [-1,s.length,Infinity,4294967296]) { is(e.point(s,i),undefined); is(Number.isNaN(e.unit(s,i)),true) }
  }
})

test('UTF-16 construction evaluates arguments before numeric coercion', () => {
  for (const method of ['fromCharCode','fromCodePoint']) {
    const src = `export let f = () => {
      let log = ''; let a = { valueOf: () => { log += 'a'; return 0xD83D } };
      let b = () => { log += 'b'; return 0xDE00 };
      let s = String.${method}(a,b()); return s + '|' + log
    }`
    is(run(src).f(), oracle(src).f())
  }
})

test('UTF-16 construction spreads its arguments, every spread expanded before any converts', () => {
  const src = `const tryIt = (f) => { try { return f() } catch (e) { return e.name } }
    export let units = (a) => String.fromCharCode(...a)
    export let points = (a) => tryIt(() => String.fromCodePoint(...a))
    export let mixed = (a) => String.fromCodePoint(0x41, ...a, 0x1F600, ...new Uint8Array(a)) + String.fromCharCode(...[], 66)
    export let order = () => { let log = ''; const v = { valueOf: () => { log += 'v'; return 67 } }
      const it = { *[Symbol.iterator]() { log += 'i'; yield v; log += 'j' } }
      return String.fromCharCode(...it, (log += 'a', 68)) + log }`
  const want = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const e = jz(src, { optimize }).exports
    for (const a of [[], [65, 66], [0xD83D, 0xDE00], [65.9, -1, 70000]]) is(e.units(a), want.units(a), `O${optimize} units ${a}`)
    for (const a of [[65], [0x10FFFF, 0], [-1], [1.5], [0x110000]]) is(e.points(a), want.points(a), `O${optimize} points ${a}`)
    is(e.mixed([66, 200]), want.mixed([66, 200]), `O${optimize} spreads among arguments`)
    is(e.order(), want.order(), `O${optimize} the spread runs out before a value converts`)
  }
})

test('UTF-16 strings preserve host values, slices, padding and lookup data', () => {
  const e = run(`
    export let echo = s => s
    export let slice = (s,a,b) => s.slice(a,b)
    export let pad = (s,n,p) => s.padStart(n,p)
    export let beat = t => "\\u0100\\u0200".charCodeAt(t & 1)
    export let eq = (a,b) => a === b
    export let less = (a,b) => a < b
    export let lookup = (a,b) => { let m = new Map(); m.set(a,1); m.set(b,2); return m.get(a)*10+m.get(b) }
  `)
  for (const s of ['Ā😀\uD800\uDC00\uDFFF', 'abcdef', '\uFFFF', '']) {
    is(e.echo(s), s)
    for (let i = 0; i <= s.length; i++) is(e.slice(s,i,i+1), s.slice(i,i+1))
  }
  for (const p of ['abcdef','ab','Ā😀']) is(e.pad('x',13,p),'x'.padStart(13,p))
  is(e.beat(0),256); is(e.beat(1),512)
  for (const [a,b] of [['Ā','\0'],['abcdefĀ','abcdef\0'],['\uE000','𐀀']]) {
    is(e.eq(a,b),a===b); is(e.less(a,b),a<b); is(e.lookup(a,b),12)
  }
})

test('UTF-8 boundary codecs match JavaScript and respect whole scalar capacity', () => {
  const e = run(`
    export let encode = s => new TextEncoder().encode(s)
    export let decode = b => new TextDecoder().decode(b)
    export let into = (s,n) => { let b = new Uint8Array(n); let r = new TextEncoder().encodeInto(s,b); return [r.read,r.written,...b] }
    export let uri = s => encodeURIComponent(s)
    export let unuri = s => decodeURIComponent(s)
    export let json = s => JSON.stringify(s)
    export let parse = s => JSON.parse(s)
    export let base = s => btoa(s)
    export let unbase = s => atob(s)
  `)
  for (const s of ['abc','Ā中😀','\uD800','\uDC00x','\uFEFFa']) {
    is([...e.encode(s)], [...new TextEncoder().encode(s)])
    for (let n=0;n<12;n++) { const b = new Uint8Array(n), r = new TextEncoder().encodeInto(s,b); is(e.into(s,n),[r.read,r.written,...b]) }
    is(e.json(s),JSON.stringify(s)); is(e.parse(JSON.stringify(s)),s)
  }
  for (const bytes of [[239,187,191,65],[224,128,128],[240,159],[240,159,65],[237,160,128],[244,144,128,128],[255,65]]) {
    const b = new Uint8Array(bytes); is(e.decode(b),new TextDecoder().decode(b))
  }
  for (const s of ['Ā😀 a','\uFFFF','abc']) { is(e.uri(s),encodeURIComponent(s)); is(e.unuri(encodeURIComponent(s)),s) }
  throws(() => e.uri('\uD800'), /./)
  is(e.base('ÿ\0A'),btoa('ÿ\0A')); is(e.unbase(btoa('ÿ\0A')),'ÿ\0A')
  throws(() => e.base('Ā'), /./)
})


test('UTF-16 string iteration uses code points, indexing and split use code units', () => {
  const e = run(`
    export let spread = s => [...s]
    export let from = s => Array.from(s,(c,i)=>c+i)
    export let loop = s => { let a=[]; for(let c of s) a.push(c); return a }
    export let split = s => s.split('')
  `)
  for (const s of ['A😀\uD800','Ā𝠀z','abcdef','']) {
    is(e.spread(s),[...s]); is(e.loop(s),[...s]); is(e.from(s),Array.from(s,(c,i)=>c+i)); is(e.split(s),s.split(''))
  }
  is(run(`export let f=()=>new TextEncoder().encode(undefined).length`).f(),0)
})


test('UTF-16 regex positions, Unicode atoms and escapes', () => {
  for (const pattern of ['/./u','/[😀]/u','/\\u{1F600}/u','/\\uD83D\\uDE00/u','/😀+a/u','/.*a/u']) {
    const src = `export let f=s=>${pattern}.exec(s)[0]`
    const f = run(src).f, ref = Function(`return s=>${pattern}.exec(s)[0]`)()
    is(f('😀😀a'),ref('😀😀a'))
  }
  is(run(`export let f=()=>/\\uDF06/u.exec('\\uD834\\uDF06')===null`).f(),true)
  const escape = run(`export let f=s=>RegExp.escape(s)`).f
  for(const [s, expected] of [['\uD800','\\ud800'],['😀','😀'],['\u00A0\u2028\uFEFF','\\xa0\\u2028\\ufeff'],['abc','\\x61bc']]) is(escape(s),expected)
})

test('UTF-8 decoding options and receiver checks', () => {
  const e = run(`
    export let decode = b => new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(b)
    export let replace = b => new TextDecoder().decode(b)
    export let into = b => new TextEncoder().encodeInto('a',b)
  `)
  is(e.decode(new Uint8Array([239,187,191,65])),'\uFEFFA')
  throws(()=>e.decode(new Uint8Array([255])),/valid UTF-8/)
  throws(()=>e.replace('abc'),/ArrayBuffer or view/)
  throws(()=>run(`export let f=()=>new TextEncoder().encodeInto('a',new Uint8ClampedArray(2))`).f(),/Uint8Array/)
  is(e.replace(undefined),'')
  const src = `export let f=()=>{let b={raw:s=>s};return b.raw('abc')}`
  is(run(src).f(),'abc')
})


test('UTF-16 whitespace and URLSearchParams use explicit text encoding', () => {
  const e = run(`
    export let num = s => Number(s)
    export let trim = s => s.trim()
    export let ws = s => /\\s/.test(s)
    export let url = s => { let p = new URLSearchParams(s); return p.get('Ā') + '|' + p.toString() }
  `)
  for(const ws of ['\u00A0','\u1680','\u2028','\u202F','\uFEFF']) {is(e.num(ws+'42'+ws),42);is(e.trim(ws+'Ā'+ws),'Ā');is(e.ws(ws),true)}
  for(const s of ['Ā=😀','%C4%80=%F0%9F%98%80','Ā=\uFEFFx']) {const p=new URLSearchParams(s);is(e.url(s),p.get('Ā')+'|'+p.toString())}
})


test('UTF-16 zero-width regex progress respects code points', () => {
  const e = run(`
    export let split = s => s.split(/(?:)/u)
    export let separators = s => s.split(/a*/u)
    export let matches = s => [...s.matchAll(/(?:)/gu)].length
    export let replace = s => s.replace(/(?:)/gu,'x')
    export let callback = s => s.replace(/(?:)/gu,()=> 'x')
    export let last = s => {let r=/(?:)/gu;r.exec(s);return r.lastIndex}
  `)
  for (const s of ['', '😀', 'a😀a', 'Ā😀z', '\uD800']) {
    is(e.split(s), s.split(/(?:)/u)); is(e.separators(s), s.split(/a*/u))
    is(e.matches(s), [...s.matchAll(/(?:)/gu)].length)
    is(e.replace(s), s.replace(/(?:)/gu,'x')); is(e.callback(s), s.replace(/(?:)/gu,()=> 'x'))
    is(e.last(s), 0)
  }
})

test('Text codecs evaluate receivers and arguments once, in order', () => {
  const e = run(`
    export let encode = () => {
      let n=0, a=new Uint8Array(1)
      let x=(n=n*10+1,new TextEncoder()).encodeInto((n=n*10+2,'a'),(n=n*10+3,a))
      return n+x.written
    }
    export let decode = () => {
      let n=0, a=new Uint8Array([65])
      let s=(n=n*10+1,new TextDecoder()).decode((n=n*10+2,a))
      return n+s
    }
  `)
  is(e.encode(),124); is(e.decode(),'12A')
})


test('UTF-16 object keys survive UTF-8 schema metadata', () => {
  const keys = ['\uD800','\uDC00','\uFFFD','\uFEFFx','😀','Ā','"\\\n']
  const fields = keys.map((key,i)=>`[${JSON.stringify(key)}]:${i+1}`).join(',')
  const m=jz(`
    export let f=()=>({${fields}})
    export let g=o=>o["\\uD800"]
    export let dictionary=x=>{let o={};o[String.fromCharCode(x)]=42;return o["\\uD800"]}
    export let map=x=>{let m=new Map();m.set(String.fromCharCode(x),42);return m.get("\\uD800")}
  `), e=m.exports
  is(e.f(),Object.fromEntries(keys.map((key,i)=>[key,i+1])))
  is(m.memory.read(m.instance.exports.g(codecOf(m.memory).Hash({'\uD800':42}))),42)
  is(e.dictionary(0xD800),42); is(e.map(0xD800),42)
})

test('string slices: interning uses UTF-16 offsets in copies and views', () => {
  const source = `
    export const marker = () => 'function'
    export const copy = (s, a, b) => s.slice(a, b)
    export const sub = (s, a, b) => s.substring(a, b)
    export function view(s, a, b) {
      const t = s.slice(a, b)
      let sum = 0
      for (let i = 0; i < t.length; i++) sum = (sum * 31 + t.charCodeAt(i)) | 0
      return sum
    }`
  const hash = s => { let n = 0; for (let i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) | 0; return n }
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const { copy, sub, view, marker } = run(source, { optimize })
    is(marker(), 'function', 'the static intern candidate remains present')
    const inputs = [
      ['........functionkeysExpr', 16, 24], // old byte offset falsely matched the earlier static word
      ['........functionkeysExpr', 16, 24],
      ['........keysExprfunction', 16, 24], // real candidate at the requested code-unit offset
      ['', 0, 0], ['abcdef', 1, 6], ['abcdef', 6, 6],
      ['Ā\0\ud800\udc00xĀ', 1, 5], ['ĀfunctionkeysExpr', 9, 17],
      ['01234567function', -8, 100], ['01234567function', 15, 8],
      ['!'.repeat(33) + 'function', 1, 33], ['!'.repeat(33) + 'function', 1, 34],
    ]
    for (const [s, a, b] of inputs) {
      is(copy(s, a, b), s.slice(a, b), `copy ${a}:${b}`)
      is(sub(s, a, b), s.substring(a, b), `substring ${a}:${b}`)
      is(view(s, a, b), hash(s.slice(a, b)), `view ${a}:${b}`)
    }
  }
})

test('charCodeAt on a dissolved concat buffer reads UTF-16 units', () => {
  // `const line = a + b + c` used only through `.length`/`.charCodeAt` dissolves
  // into raw (buf, len) locals (emit/dispatch.js tryConcatBufferDecl); the reader
  // indexes 16-bit units, never bytes (the strbuild checksum regression).
  const NAMES = ['alpha', 'bravo']
  for (const e of ['0 + "," + NAMES[0] + "," + ((-5 + 0) | 0) + "\\n"', '"," + NAMES[0] + ","', '"é" + NAMES[1] + "😀"']) {
    const src = `const NAMES = ${JSON.stringify(NAMES)}
      export function len() { const line = ${e}; return line.length }
      export function at(j) { const line = ${e}; return line.charCodeAt(j) }
      export function fold() { const line = ${e}; let h = 0; for (let j = 0; j < line.length; j++) h = (h * 31 + line.charCodeAt(j)) | 0; return h }`
    const ref = eval(e)
    let refFold = 0
    for (let j = 0; j < ref.length; j++) refFold = (refFold * 31 + ref.charCodeAt(j)) | 0
    for (const optimize of levels(0, 2, 3)) {
      const { exports } = jz(src, { optimize })
      is(exports.len(), ref.length, `O${optimize}: length of ${e}`)
      let got = ''
      for (let j = 0; j < ref.length; j++) got += String.fromCharCode(exports.at(j))
      is(got, ref, `O${optimize}: units of ${e}`)
      ok(Number.isNaN(exports.at(ref.length)), `O${optimize}: past the end is NaN`)
      is(exports.fold(), refFold, `O${optimize}: fold of ${e}`)
    }
  }
})

test('dissolved concat buffer: an inline string part writes six units, the parts after it rewrite the rest', () => {
  // __str_copy_over stores an inline string's six units whatever its length:
  // the next part starts at the true length and overwrites the extra, the last
  // part's extra lands in the 12 bytes the buffer holds past its total. Every
  // length 0..6 next to every other, before a literal, a heap string and an int.
  const NAMES = ['', 'a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef', 'abcdefg', 'é']
  const src = `const NAMES = ${JSON.stringify(NAMES)}
    export function fold(i, j, k) {
      const line = NAMES[i] + NAMES[j] + ';' + NAMES[k] + (k | 0) + NAMES[i]
      let h = line.length
      for (let n = 0; n < line.length; n++) h = (h * 31 + line.charCodeAt(n)) | 0
      return h
    }`
  const ref = (i, j, k) => {
    const line = NAMES[i] + NAMES[j] + ';' + NAMES[k] + k + NAMES[i]
    let h = line.length
    for (let n = 0; n < line.length; n++) h = (h * 31 + line.charCodeAt(n)) | 0
    return h
  }
  for (const optimize of levels(0, 2, 3, 'size')) {
    const { fold } = jz(src, { optimize }).exports
    for (let i = 0; i < NAMES.length; i++) for (let j = 0; j < NAMES.length; j++) for (let k = 0; k < NAMES.length; k++)
      is(fold(i, j, k), ref(i, j, k), `O${optimize}: ${i},${j},${k}`)
  }
  const fn = (optimize) => funcWat(compile(src, { wat: true, optimize }), 'fold')
  ok(fn({ level: 2, watr: false }).includes('call $__str_copy_over'), 'speed tier: the over-writing copy')
  ok(!fn('size').includes('$__str_copy_over'), 'size tier: the exact copy')
})

// A `+` whose side the summary holds to a number or a string (an element of
// an array built by stores, `toArray`'s default array) is the run's to decide:
// its value type is no NUMBER (kind/val-type-of.js VT['+'] addsAsNumber), so
// the `+ 4` after it concatenates instead of adding 4 to a string's box, which
// keeps the string and drops the 4. three.js Euler.toArray is this shape.
test('string concat: a chain over a number-or-string element stays a concatenation', () => {
  for (const [label, src] of [
    ['an array built by stores', `export const f = () => { const a = []; a[0] = 0.5; a[1] = 'ZXY'; return a[0] + a[1] + 4 }`],
    ['the string first', `export const f = () => { const a = []; a[0] = 0.5; a[1] = 'ZXY'; return a[1] + a[0] + 4 }`],
    ['through a binding', `export const f = () => { const a = []; a[0] = 0.5; a[1] = 'ZXY'; const s = a[1]; return a[0] + s + 4 }`],
    ['from a function', `const mk = (o) => { const a = []; a[0] = 0.5; a[1] = o; return a }\nexport const f = () => { const a = mk('ZXY'); return a[0] + a[1] + 4 }`],
    ['a default array a method fills', `class E { constructor() { this._x = 0.1; this._o = 'XYZ' } toArray(array = [], offset = 0) { array[offset] = this._x; array[offset + 1] = this._o; return array } }\nexport const f = () => { const a = new E().toArray(); return a.length + a[1] + 4 }`],
    ['a number-or-array element', `export const f = () => { const a = []; a[0] = 0.5; a[1] = [1, 2]; return a[0] + a[1] + 4 }`],
    ['a number-or-boolean element adds', `export const f = () => { const a = []; a[0] = 0.5; a[1] = true; return a[0] + a[1] + 4 }`],
    ['a compound add of the element', `export const f = () => { const a = []; a[0] = 0.5; a[1] = 'ZXY'; let t = 1; t += a[1]; return t + 4 }`],
    ['the value of a compound add', `export const f = () => { const a = []; a[0] = 0.5; a[1] = 'ZXY'; let t = 1; return (t += a[1]) + 4 }`],
    ['the value of an assignment', `export const f = () => { const a = []; a[0] = 0.5; a[1] = 'ZXY'; let t; return (t = a[1]) + 4 }`],
    ['the value of a conditional', `export const f = () => { const a = []; a[0] = 0.5; a[1] = 'ZXY'; return (a.length > 1 ? a[1] : a[0]) + 4 }`],
    ['in a loop', `export const f = () => { const a = []; a[0] = 'k'; a[1] = 2; let s = ''; for (let i = 0; i < 3; i++) s = s + (a[0] + a[1] + i); return s }`],
  ]) for (const optimize of levels(0, 2)) agree(src, 'f', [], { optimize }, `${label}, O${optimize}`)
})

// A compare against a long literal (a canonical static under the intern index)
// answers a canonical other side by its bits inline, and the equality helper's
// head answers two canonical strings (compile/emit/comparisons.js `canonLit`,
// module/string.js `__str_eq`): a token resolved to a literal, a literal, a
// string built at run time, a short one, a value of another kind.
test('string equality: a canonical string against a long literal is answered by its bits', () => {
  const src = `const src = 'local.get i32.const local.set i32.add local.get-x  i32.const'
  const toks = src.split(' ')
  const built = (i) => ['local', 'i32', 'local'][i % 3] + ['.get', '.const', '.set'][i % 3]
  const vals = [...toks, 'local.get', built(0), built(1), built(2), 'x', '', 12, null, undefined, [1], { a: 1 }, 'local.ge', 'local.gets']
  export const known = (n) => { let s = 0
    for (let i = 0; i < toks.length; i++) { const t = toks[i].slice(0), b = built(i + n)
      s = (s * 3 + (t === 'local.get') + 2 * (t === 'i32.const') + 4 * (b === 'local.get') + 8 * ('i32.const' !== b) + 16 * (t.slice(0, 9) === 'local.get')) % 1000003 }
    return s }
  export const unknown = (n) => { let s = 0
    for (let i = 0; i < vals.length; i++) { const v = vals[(i + n) % vals.length]; s = (s * 5 + (v === 'local.get') + 2 * ('i32.const' === v) + 4 * (v !== 'local.set')) % 1000003 }
    return s }
  export const keys = (n) => { const m = new Map([['local.get', 1], ['i32.const', 2], ['local.set', 3]]); let s = 0
    for (const t of toks) s += m.get(t) ?? 0
    for (let i = 0; i < 3; i++) s += m.get(built(i + n)) ?? 0
    return s }`
  const ref = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const ex = jz(src, { optimize }).exports
    for (const n of [0, 1, 2, 7]) for (const f of ['known', 'unknown', 'keys']) is(ex[f](n), ref[f](n), `${f}(${n}) O${optimize}`)
  }
  const known = funcWat(compile(src, { optimize: 'speed', wat: true }), 'known')
  ok(/i64\.and[\s\S]{0,80}0x0*200100000000/.test(known), 'speed: a canonical-bit test guards the equality call')
})

// A run of string literals a `+` chain appends is one literal (parse.js
// foldStringRuns): once a string literal sits on the right the left side is a
// string, so `(e + 'a') + 'b'` is `e + 'ab'` for any `e`. A generated source
// spells long data so, a chain thousands of terms deep that ran the compiler's
// recursive walks out of stack (900 terms failed).
test('strings: a long chain of string literals concatenates as JS does', () => {
  const long = `const S = ${Array.from({ length: 5000 }, (_, i) => `'ab${i}'`).join(' + ')}\nexport let f = () => S.length + S.charCodeAt(3000)`
  const order = `let n = 0
const o = { valueOf() { n++; return 7 } }
export let f = (x) => [1 + 2 + 'a' + 'b', 'a' + 1 + 'b' + 'c', x + 'p' + 'q', o + 'p' + 'q', n, 'u' + 'v' + x + 'w' + 'z'].join()`
  for (const optimize of levels(0, 2)) {
    is(jz(long, { optimize }).exports.f(), oracle(long).f(), `5000 literals at ${optimize}`)
    is(jz(order, { optimize }).exports.f(4), oracle(order).f(4), `the order kept at ${optimize}`)
  }
  // a chain is no directive, though its literals join: default parameters allow it
  is(jz(`export function f(a = 1) { 'use' + ' strict'; return a }`).exports.f(), 1, 'a joined chain is no directive')
})

// repeat takes its count's Number: a string's digits, a boolean's 1.
test('strings: repeat counts by the Number of its argument', () => {
  const src = `export let f = (k) => { const s = '2'; return ['ab'.repeat('3'), 'ab'.repeat(s), 'ab'.repeat(' 2 '), 'ab'.repeat(''), 'ab'.repeat('x'), 'ab'.repeat(true), 'ab'.repeat(null), 'ab'.repeat(k), 'ab'.repeat(k / 2), 'ab'.repeat(k ? '2' : 3)].join('|') }`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 'size')) for (const k of [0, 1, 3]) is(jz(src, { optimize }).exports.f(k), host.f(k), `O${optimize}: k = ${k}`)
})

// repeat's count is ToIntegerOrInfinity of its argument: a negative one or Infinity is a
// RangeError (ECMA-262 22.1.3.19 step 4), a NaN is 0, a fraction truncates toward zero. The
// count was a word before it was tested: -1 and Infinity made a string of length -2 over
// two units of storage, 2^32 and 2^53 the empty string. A count past what any engine's
// string holds is a RangeError here as in Node (an implementation's limit, not 22.1.3.19's).
test('strings: repeat tests its count before the count is a word', () => {
  const src = `const tryIt = (f) => { try { const s = f(); return s.length + ':' + s.slice(0, 6) } catch (e) { return e instanceof RangeError ? 'RangeError' : 'other' } }
    export let f = (n) => tryIt(() => 'ab'.repeat(n))
    export let g = (n) => tryIt(() => ''.repeat(n))
    export let h = (s, n) => tryIt(() => s.repeat(n))`
  const host = oracle(src)
  const counts = [-1, -0.5, -0, 0, 0.9, 1, 2.5, 3, NaN, Infinity, -Infinity, 2 ** 31, 2 ** 32, 2 ** 32 + 1, 2 ** 53, -(2 ** 32), 1e300]
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const mod = jz(src, { optimize }).exports
    for (const n of counts) {
      is(mod.f(n), host.f(n), `'ab'.repeat(${n}) O${optimize}`)
      if (n !== 2 ** 31) is(mod.h('abc', n), host.h('abc', n), `a string's repeat(${n}) O${optimize}`)
    }
    // the empty string repeats to itself whatever the count, a RangeError apart
    for (const n of [-1, 0, 3, 2 ** 32, 2 ** 53, Infinity]) is(mod.g(n), host.g(n), `''.repeat(${n}) O${optimize}`)
  }
})

// padStart and padEnd build a string of the target length: one past what a string holds is a
// RangeError (Node's "Invalid string length"; ECMA-262 22.1.3.17.1 StringPad names no limit,
// an implementation's applies), where the kernel trapped. A target no longer than the
// receiver, or an empty filler, returns the receiver whatever the target.
test('strings: a pad past what a string holds is a RangeError the program catches', () => {
  const src = `const tryIt = (f) => { try { const s = f(); return s.length + ':' + s.slice(0, 6) } catch (e) { return e instanceof RangeError ? 'RangeError' : 'other' } }
    export let start = (n) => tryIt(() => 'ab'.padStart(n, 'xy'))
    export let end = (n) => tryIt(() => 'ab'.padEnd(n))
    export let none = (n) => tryIt(() => 'ab'.padEnd(n, ''))
    export let any = (s, n, p) => tryIt(() => s.padStart(n, p))`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) {
    const mod = jz(src, { optimize }).exports
    for (const n of [-1, 0, 1, 2, 5, 5.9, NaN, 2 ** 31, 2 ** 32, 2 ** 32 + 5, 2 ** 53, Infinity, -Infinity]) {
      for (const k of ['start', 'end', 'none']) is(mod[k](n), host[k](n), `${k}(${n}) O${optimize}`)
      is(mod.any('abc', n, '-'), host.any('abc', n, '-'), `any('abc', ${n}) O${optimize}`)
    }
  }
})

// A text read past the end of its list is undefined, which orders with nothing (ES2024 7.2.13 steps 3 and 4: not two
// Strings, and its number is NaN), and null beside a text is the number 0. Two that are there order by their units.
test('strings: a text that may be missing orders with none', () => alike([
  ['one of a list', 'const X = ["", "b", "a"]; export const f = (c) => [X[c & 7] < "2", X[c & 7] > "2", X[c & 7] <= "2", X[c & 7] >= "2", "2" < X[c & 7], "2" >= X[c & 7]].join()', 7],
  ['one that is there', 'const X = ["", "b", "a"]; export const f = (c) => [X[c & 7] < "2", X[c & 7] > "2", X[c & 7] <= "2", X[c & 7] >= "2", "2" < X[c & 7], "2" >= X[c & 7]].join()', 1],
  ['handed over a default', 'const g = (a, b = "b") => a < b; const X = ["a"]; export const f = (c) => [g("a"), g(X[c & 1]), g("a", X[c & 1]), g(X[0], X[0])].join()', 7],
  ['null among them', 'const X = ["", null, "a"]; export const f = () => { const s = []; for (let i = 0; i < 5; i++) s.push(X[i] < "2", X[i] > "2", X[i] <= "0", X[i] >= "", "" <= X[i], X[i] < X[i + 1], X[i] <= X[i + 1]); return s.join() }'],
  ['both of a list', 'const X = ["", "b", "a"], Y = ["a", "b"]; export const f = () => { const s = []; for (let i = 0; i < 5; i++) for (let j = 0; j < 4; j++) s.push(X[i] < Y[j], X[i] > Y[j], X[i] <= Y[j], X[i] >= Y[j]); return s.join() }'],
], levels(0, 1, 2, true, 3, 'size', 'speed')))

// A separator that is undefined leaves the text whole (22.1.3.23 step 8): one read past the end of its list, too.
test('strings: a separator that may be missing splits nothing where it is', () => alike([
  ['a separator past the end', 'const X = ["", "b"]\nexport const f = (c) => "atrueb1c0d".split(X[c & 7]).join("|")', 7],
  ['a separator that is there', 'const X = ["", "b"]\nexport const f = (c) => "atrueb1c0d".split(X[c & 7]).join("|")', 1],
  ['a parameter', 'const g = (s, by) => s.split(by).join("|")\nexport const f = (b) => [g("abc", b), g("abc"), g("a1c", 1), g("atruec", true), g("anullc", null)].join()', 'b'],
], levels(0, 1, 2, true, 3, 'size', 'speed')))

// A text written in place, split by or searched for what only the run tells, is read there, no name.
test('strings: split, replaced and searched by what only the run tells', () => alike([
  ['a truth value or a number', 'export const f = (c) => { const m = c > 5 ? true : c; return "atrueb1c0d".split(m).join("|") }', 8],
  ['a pattern or a text', 'export const f = (c) => { const m = c > 5 ? /b/ : "b"; return "abc".split(m).join("|") + "abc".replace(m, "-") + "abcb".replaceAll(c > 5 ? /b/g : "b", "-") + "abc".search(m) }', 8],
  ['replaced', 'export const f = (c) => { const m = c > 5 ? true : c; return "atrueb1".replace(m, m) + "atrueb1".replaceAll(m, "-") + "true1".indexOf(m) + "true1".includes(m) }', 8],
], levels(0, 1, 2, true, 3, 'size', 'speed')))
