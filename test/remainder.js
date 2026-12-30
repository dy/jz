// `%` of a runtime divisor (module/core.js `__rem`): the dividend below the
// divisor is itself, below twice the divisor one exact subtraction, integers
// with the dividend below 2^53 the quotient's truncation, anything else the
// long division of `__rem_div`. The first two are the whole of
// `__rem`, small enough for the engine to inline at a ring buffer's wrap
// (`(p + 1) % n`, `(x % n + n) % n`). Every sign, zero, infinity and NaN
// agrees with the host.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'

const VALUES = [0, -0, 1, -1, 2.5, -2.5, 3, -3, 5, 6, 7, 10, 0.1, 0.3, 4.999999999999999, 9.999999999999998, 2 ** 31, -(2 ** 31), 2 ** 53, 1e300, -1e300,
  5e-324, Number.MAX_VALUE, -Number.MAX_VALUE, Infinity, -Infinity, NaN]
const src = `export let rem = (a, b) => a % b
export let wrap = (x, n) => (x % n + n) % n
export let ring = (n, len, steps) => { let buf = new Float64Array(len), p = 0, s = 0
  for (let i = 0; i < steps; i++) { buf[p] = i; s += buf[(p + len - 1) % len]; p = (p + 1) % n } return s + p }`

test('remainder: dynamic counter bounds preserve sign and effects across calls', () => {
  const loops = {
    positive: 'for(let i=0;i<n;i++) out.push(keep(i%6))',
    negativeZero: 'for(let i=-0;i<n;i++) out.push(keep(i%6))',
    negative: 'for(let i=-6;i<n;i++) out.push(keep(i%6))',
    fraction: 'for(let i=0;i<n;i+=0.5) out.push(keep(i%6))',
    bodyWrite: 'for(let i=0;i<n;i++){if(i===1)i=-6;out.push(keep(i%6));if(i===-6)break}',
    captured: 'for(let i=0;i<n;i++){const change=()=>{i=-6};change();out.push(keep(i%6));break}',
    condition: 'for(let i=0;(i=-6)<n;i++){out.push(keep(i%6));break}',
    divisorEffect: 'for(let i=0;i<n;i++) out.push(keep(i%step()))',
    initializerWrite: 'for(let i=0,j=(i=-6);i<n;i++) out.push(keep(i%6))',
    initializerNegativeZero: 'for(let i=0,j=(i=-0);i<n;i++) out.push(keep(i%6))',
    exits: 'for(let i=0;i<n;i++){if(i===2)continue;out.push(keep(i%6));if(i===7)break}',
  }
  for (const optimize of levels(0, 2, 3, 'size')) {
    for (const name of ['positive', 'positive', 'negativeZero', 'positive', 'negative', 'fraction', 'bodyWrite', 'captured', 'condition', 'divisorEffect', 'initializerWrite', 'initializerNegativeZero', 'exits']) {
      const source = `let calls=0; function keep(x){calls++;return x}
        function step(){calls++;return 6}
        export function f(n){calls=0;let out=[];${loops[name]};return out}
        export function effects(){return calls}`
      const host = oracle(source), wasm = run(source, { optimize })
      for (const n of [0, 1, 9, 1, 1.5, NaN]) {
        const got = wasm.f(n), want = host.f(n)
        ok(got.length === want.length && got.every((v, i) => Object.is(v, want[i])), `${optimize}: ${name}(${n}) preserves every value and zero sign`)
        is(wasm.effects(), host.effects(), 'each argument, divisor and callee effect occurs once')
      }
    }
  }
})

test('remainder: integer dividends retain zero sign through returns, storage and updates', () => {
  const source = `
    export function direct(x) { return (x | 0) % 3 }
    export function negative(x) { return (x | 0) % -3 }
    export function local(x) { const r = (x | 0) % 3; return r }
    export function update(x) { let r = x | 0; r %= 3; return r }
    export function runtime(x, y) { let r = x | 0; r %= y | 0; return r }
    export function truncated(x, y) { let r = x | 0; r %= y | 0; return r | 0 }
    export function member(x) { const a = new Int32Array([x]); return a[0] % 3 }
    export function effect(x) { let calls = 0; function next() { calls++; return x | 0 }
      const r = next() % 3; return [r, calls] }
  `
  const host = oracle(source)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const wasm = run(source, { optimize })
    for (const x of [0, -0, -6, -6, 6, -1, 1, -2147483648, 2147483647, NaN, 0]) {
      for (const name of ['direct', 'negative', 'local', 'update', 'member'])
        ok(Object.is(wasm[name](x), host[name](x)), `${optimize}: ${name}(${x})`)
      for (const y of [0, -1, 1, 3, -3, -2147483648]) for (const name of ['runtime', 'truncated'])
        ok(Object.is(wasm[name](x, y), host[name](x, y)), `${optimize}: ${name}(${x}, ${y})`)
      const got = wasm.effect(x), want = host.effect(x)
      ok(Object.is(got[0], want[0]) && got[1] === 1, `${optimize}: dividend runs once`)
    }
  }
})

test('remainder: every pair of operands agrees with the host', () => {
  for (const optimize of levels(0, 2, 3)) {
    const host = oracle(src), m = run(src, { optimize })
    let bad = 0
    for (const a of VALUES) for (const b of VALUES) {
      if (!Object.is(m.rem(a, b), host.rem(a, b)) || !Object.is(m.wrap(a, b), host.wrap(a, b))) { bad++; is(m.rem(a, b), host.rem(a, b), `${a} % ${b} at ${optimize}`); is(m.wrap(a, b), host.wrap(a, b), `wrap(${a}, ${b}) at ${optimize}`) }
    }
    is(bad, 0, `no pair disagrees at ${optimize}`)
    for (const [n, len, steps] of [[7, 7, 30], [5, 8, 30], [1, 3, 10], [0, 4, 6], [2.5, 4, 9]])
      ok(Object.is(m.ring(n, len, steps), host.ring(n, len, steps)), `ring(${n}, ${len}, ${steps}) at ${optimize}`)
  }
})

test('remainder: positive runtime integer divisors use exact word arithmetic', () => {
  const source = `
    export function unsigned(x, y) { const d = (y & 255) + 1; const r = (x >>> 0) % d; return r }
    export function signed(x, y) { return (x | 0) % ((y & 255) + 1) }
    export function bounded(x, y) { const r = (x & 65535) % ((y & 255) + 1); return r }
    export function order(x, y) { let a = x | 0; const r = a % ((a = y & 255) + 1); return [r, a] }
  `
  const host = oracle(source)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const wasm = run(source, { optimize })
    for (const x of [0, -0, -6, 6, -1, 2147483647, 2147483648, 4294967295, NaN])
      for (const y of [0, 1, 2, 255, -1, 0]) {
        for (const name of ['unsigned', 'signed', 'bounded'])
          ok(Object.is(wasm[name](x, y), host[name](x, y)), `${optimize}: ${name}(${x}, ${y})`)
        const got = wasm.order(x, y), want = host.order(x, y)
        ok(Object.is(got[0], want[0]) && got[1] === want[1], `${optimize}: dividend precedes divisor assignment`)
      }
  }
  const text = wat(source, { optimize: 0 })
  ok(text.includes('i32.rem_u'), 'unsigned integer remainder is native')
  ok(text.includes('i32.rem_s'), 'signed integer remainder is native')
  for (const name of ['unsigned', 'signed', 'bounded'])
    ok(!funcWat(text, name).includes('call $__rem'), `${name}: proved nonzero divisor needs no generic remainder helper`)
})

test('remainder: cyclic bounds preserve fractions and negative writes', () => {
  const source = `
    export function fraction(n) { let j = 0; for(let i = 0; i < n; i++) j = (j + 0.5) % 7; return j }
    export function mixed(n) { let j = 0; for(let i = 0; i < n; i++) {
      if (i === 2) j = -8; j = (j + 1) % 7
    } return j }
    export function zero(n) { let j = -0; for(let i = 0; i < n; i++) j = j % 7; return j }
  `
  const host = oracle(source)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const wasm = run(source, { optimize })
    for (const name of ['fraction', 'mixed', 'zero']) for (const n of [0, 1, 2, 3, 3, 4, 14, 15, 0])
      ok(Object.is(wasm[name](n), host[name](n)), `${optimize}: ${name}(${n})`)
  }
})

// A cursor `p = (p + 1) % M` by a module constant holds the bound the literal
// gives (compile/analyze-scans.js through intExprRange): an integer local, and
// a negative divisor or start keeps the dividend's sign and its -0.
test('remainder: a cyclic cursor by a module constant is a word, of either sign', () => {
  const source = `const M = 16, K = -5
    const T = new Float64Array(M)
    export function cursor(n) { let p = 0, s = 0; for (let i = 0; i < n; i++) { T[p] += i; s += T[p]; p = (p + 1) % M } return s + p }
    export function negative(n) { let p = 0; for (let i = 0; i < n; i++) p = (p + 1) % K; return p }
    export function below(n) { let p = -3, r = 0; for (let i = 0; i < n; i++) { p = (p - 1) % M; r = 1 / p } return r }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const wasm = run(source, { optimize }), host = oracle(source)
    for (const name of ['cursor', 'negative', 'below']) for (const n of [0, 1, 4, 5, 13, 16, 17, 40])
      ok(Object.is(wasm[name](n), host[name](n)), `${optimize}: ${name}(${n})`)
    // (a version's copy names its word apart: `$pint…`)
    const body = funcWat(wat(source, { optimize }), 'cursor')
    ok(/\(local \$p\w* i32\)/.test(body) && !/\(local \$p f64\)/.test(body), `${optimize}: the cursor is an i32 local`)
  }
})

test('remainder: unsigned helper results retain their word proof in floating locals', () => {
  const source = `export function sequence(seed,n){
    let state=seed|0;
    const next=()=>{state=(state+1)|0;return state>>>0};
    let sum=0;
    for(let i=0;i<n;i++){const count=3+next()%5;sum+=next()%(16-count)}
    return [sum,state]
  }`
  const unsafe = `
    export function absent(x,i,y){const a=new Uint32Array([x]);const v=a[i];return v%((y&7)+1)}
    export function union(x,c,y){let v=x>>>0;if(c)v=undefined;return v%((y&7)+1)}
    export function plain(x,y){const v=x;return v%((y&7)+1)}
    export function zero(y){let v=-0;return v%((y&7)+1)}
    export function order(x,y){let value=x|0,calls=0;
      const next=()=>{calls++;value=(value+1)|0;return value>>>0};
      const r=next()%((next()&7)+1);return [r,value,calls]}
  `
  const host=oracle(source), fallback=oracle(unsafe)
  for(const optimize of levels(0,1,2,3,'size')) {
    const wasm=run(source,{optimize}), other=run(unsafe,{optimize})
    for(const seed of [0,-1,2147483646,2147483647,4294967295,NaN])
      for(const n of [0,1,2,9,9,0]) is(wasm.sequence(seed,n),host.sequence(seed,n),`${optimize}: sequence(${seed},${n})`)
    for(const x of [0,-0,-6,-1,2147483648,4294967295,2**40+0.5,NaN,Infinity])
      for(const y of [0,1,7]) {
        for(const i of [-1,0,1]) ok(Object.is(other.absent(x,i,y),fallback.absent(x,i,y)),`${optimize}: present element required`)
        for(const c of [0,1]) ok(Object.is(other.union(x,c,y),fallback.union(x,c,y)),`${optimize}: missing union retained`)
        ok(Object.is(other.plain(x,y),fallback.plain(x,y)),`${optimize}: unproven number retained`)
        ok(Object.is(other.zero(y),-0),`${optimize}: negative zero is not uint32`)
        is(other.order(x,y),fallback.order(x,y),`${optimize}: both source calls run once in order`)
      }
  }
  if(belowOpt(2)) return
  const text=wat(source,{optimize:'size'})
  ok(text.includes('i32.rem_u'),'helper results use unsigned word remainder')
  ok(!text.includes('$__rem'),'bounded divisors need no generic remainder runtime')
})

test('remainder: the wrap runs without the division loop', () => {
  if (belowOpt(2)) return
  const text = wat(src, { optimize: 2 })
  const rem = funcWat(text, '__rem')
  ok(rem.length > 0, '__rem is linked')
  ok(!/\(loop/.test(rem), '__rem itself has no loop')
  ok(/call \$__rem_div/.test(rem), 'it leaves the division to __rem_div')
})

// Integers below 2^53 take x − trunc(x/y)·y: exact, since the quotient's rounding
// error (below 1/y) never reaches an integer the true quotient is not. Pairs from
// every magnitude to 2^53, both signs, and the neighbours of 2^53 either side.
test('remainder: integer operands agree with the host at every magnitude', () => {
  const m = run(src, { optimize: 2 })
  let r = 12345, bad = 0
  const rnd = () => (r = (Math.imul(r, 1664525) + 1013904223) >>> 0) / 4294967296
  for (let i = 0; i < 20000; i++) {
    const a = Math.floor(rnd() * 2 ** Math.floor(rnd() * 54)) * (rnd() < 0.5 ? -1 : 1)
    const b = Math.max(1, Math.floor(rnd() * 2 ** Math.floor(rnd() * 40))) * (rnd() < 0.3 ? -1 : 1)
    for (const [x, y] of [[a, b], [a, 3 * b], [-0, b], [2 ** 53 - 1 - i, b], [2 ** 53 + 2 * i, b], [a + 0.5, b]])
      if (!Object.is(m.rem(x, y), x % y) && bad++ < 5) is(m.rem(x, y), x % y, `${x} % ${y}`)
  }
  is(bad, 0, 'no integer pair disagrees')
})

// A polyphase resampler's test of a stride (`srcIdx % up === 0` under `srcIdx =
// n * down - k`): the dividend is an integer the loop's words bound below 2^63
// and the divisor a word of the integral copy, so the remainder is the i64
// hardware's behind a zero test, never a call; the quotient under the test is
// exact, an index of words.
test('remainder: an integral dividend of bounded magnitude by a word takes the i64 remainder', () => {
  const src = `const data = new Float64Array(64), h = new Float64Array(9)
    for (let i = 0; i < 64; i++) data[i] = ((i * 37) % 11) / 7 - 0.5
    for (let k = 0; k < 9; k++) h[k] = 1 / (1 + k)
    const poly = (x, taps, up, down) => {
      if (!up) up = 1
      if (!down) down = 1
      const xLen = x.length, hLen = taps.length
      const outLen = Math.floor(((xLen - 1) * up + hLen + down - 1) / down)
      let acc = 0
      for (let n = 0; n < outLen; n++) {
        let sum = 0
        const upIdx = n * down
        for (let k = 0; k < hLen; k++) {
          const srcIdx = upIdx - k
          if (srcIdx >= 0 && srcIdx % up === 0) { const xi = srcIdx / up; if (xi < xLen) sum += taps[k] * x[xi] }
        }
        acc += sum * (n & 1 ? 1 : -1)
      }
      return acc
    }
    export let run = (u, d) => poly(data, h, +u, +d)`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = run(src, { optimize })
    for (const [u, d] of [[3, 2], [1, 1], [0, 2], [2, 0], [2.5, 2], [3, -1], [NaN, 1], [6, 4]]) is(m.run(u, d), js.run(u, d), `up ${u}, down ${d} at ${optimize}`)
  }
  if (belowOpt(3)) return
  const text = wat(src, { optimize: 3 })
  ok(/i64\.rem_s/.test(text), 'the stride test is an i64 remainder')
})

// A planar deinterleave's source index, `(i % seg) * ch + ~~(i / seg)` under
// `seg = Math.floor(len / ch)`: the divisor is an integer of no i32 view, the
// dividend a counter below a length.
test('remainder: an integral divisor of no word, a rounding of a quotient, takes the i64 remainder', () => {
  const src = `const deinterleave = (samples, ch) => {
      const len = samples.length, seg = Math.floor(len / ch), out = new Float32Array(len)
      for (let i = 0; i < len; i++) { const si = (i % seg) * ch + ~~(i / seg); out[i] = samples[si] }
      return out
    }
    export let run = (n, ch) => { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = i * 0.25; const o = deinterleave(x, +ch); let s = 0; for (let i = 0; i < n; i++) s += o[i] * (i + 1); return s }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = run(src, { optimize })
    for (const [n, ch] of [[12, 2], [12, 3], [7, 2], [1, 2], [0, 2], [6, 1], [6, 7], [6, 0], [6, 2.5]]) is(m.run(n, ch), js.run(n, ch), `n ${n}, ch ${ch} at ${optimize}`)
  }
  if (belowOpt(3)) return
  ok(/i64\.rem_s/.test(wat(src, { optimize: 3 })), 'the segment index is an i64 remainder')
})

// `a % b` is the exact binary fmod. `a - trunc(a/b) * b` matches it only for an
// integer divisor where |a| < 2^53; past it the quotient's rounding reaches the
// next integer, and a divisor with a fraction rounds its product even below it.
test('remainder: a literal divisor stays exact past 2^53 and with a fraction', () => {
  const xs = [1e23, -1e23, 2 ** 53 + 2, 27021597764222976, 1e300, -1e300, 123456789012345680000, 9007199254740993, 1e16 + 2, 5.5, -5.5, 0, -0, 7, -7, 2 ** 52 + 0.5, NaN, Infinity, -Infinity]
  for (const d of ['7', '3.7', '1', '0.1', '1e300', '65536']) {
    const src = `export let f = (x) => x % ${d}`
    const js = oracle(src)
    for (const optimize of levels(0, 2, 3)) {
      const m = run(src, { optimize })
      for (const x of xs) is(m.f(x), js.f(x), `${x} % ${d} at ${optimize}`)
    }
  }
})

// A quotient's magnitude is its dividend's only where the divisor is at least one in
// magnitude: `Math.floor(len / d)` with d tiny is far past the length, and its
// remainder by a literal is not a word's.
test('remainder: a quotient by a divisor below one keeps no bound of its dividend', () => {
  const src = `export let f = (n, d) => { const a = new Float64Array(n); const len = a.length; const q = Math.floor(len / d); return q % 7 }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = run(src, { optimize })
    for (const [n, d] of [[1000, 1e-20], [1000, 0.5], [1000, 3], [7, 1e-300], [5, -1e-18], [0, 2], [9, 0]]) is(m.f(n, d), js.f(n, d), `n ${n}, d ${d} at ${optimize}`)
  }
})

// The i64 remainder by an integral divisor of no word takes any magnitude: a divisor
// past 2^63 or infinite saturates to a word that leaves every smaller dividend as the
// remainder, NaN truncates to the zero the test answers with NaN.
test('remainder: an integral divisor of any magnitude takes the i64 remainder', () => {
  const src = `const pick = (n, ch) => { const seg = Math.floor(n / ch); let s = 0; for (let i = 0; i < n; i++) s += (i % seg) * 3 + (i % seg === i ? 1 : 0); return s }
    export let f = (n, ch) => pick(n, +ch)`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = run(src, { optimize })
    for (const [n, ch] of [[12, 2], [12, 1e-300], [12, -1e-300], [12, 0], [12, -0], [12, NaN], [12, -2], [12, 1e30], [0, 1], [5, Infinity], [5, -Infinity]]) is(m.f(n, ch), js.f(n, ch), `n ${n}, ch ${ch} at ${optimize}`)
  }
  if (belowOpt(2)) return
  ok(/i64\.rem_s/.test(wat(src, { optimize: 2 })), 'the counter takes the i64 remainder by the divisor of no word')
})

// ToInt32 of a quotient of two words is their integer division: a zero
// divisor gives 0 (±Infinity and NaN convert so), -1 the negation (INT_MIN / -1
// is 2^31, whose word is INT_MIN); a divisor above zero needs neither test.
test('remainder: a truncated quotient of words divides in words, a zero divisor 0 and -1 the negation', () => {
  const source = `export let q = (a, b) => ((a | 0) / (b | 0)) | 0
    export let qn = (a, b) => ~~((a | 0) / ((b & 255) + 1))`
  const host = oracle(source)
  const xs = [0, 1, -1, 7, -7, 100, 2147483647, -2147483648]
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const m = run(source, { optimize })
    for (const a of xs) for (const b of [...xs, 0, 2, -2, 3]) {
      is(m.q(a, b), host.q(a, b), `O${optimize}: q(${a}, ${b})`)
      is(m.qn(a, b), host.qn(a, b), `O${optimize}: qn(${a}, ${b})`)
    }
  }
  // the lowering is intDivLower's (src/ir/numeric.js wordQuotient): an optimizing tier's
  const text = wat(source, { optimize: 2 })
  for (const name of ['q', 'qn']) {
    ok(funcWat(text, name).includes('i32.div_s'), `${name}: the hardware division`)
    ok(!funcWat(text, name).includes('f64.div'), `${name}: no float quotient`)
  }
})

// A remainder by one is the value less its truncation, with the value's sign: an oscillator's
// phase wrapped each sample (`p = (p + inc) % 1`). Exact for every Number, so it takes no division
// (the literal divisor's `t - trunc(t / 1) * 1` under a test of magnitude before).
test('remainder: by one is the value less its truncation, exact for every Number', () => {
  const src = `export let one = (x) => x % 1
    export let minus = (x) => x % -1
    export let half = (x) => (x * 0.5) % 1
    export let phase = (n, inc) => { let p = 0, s = 0; for (let i = 0; i < n; i++) { p = (p + inc) % 1; s += p } return s }
    export let stepped = (n, inc) => { let p = 0.5, s = 0; for (let i = 0; i < n; i++) s += (p += inc) % 1; return s * 1024 + p }`
  const host = oracle(src)
  const more = [0.25, -0.25, 0.9999999999999999, -0.9999999999999999, 1.0000000000000002, 2 ** 52 + 0.5, 2 ** 52 + 1, -(2 ** 52) - 0.5, 2 ** 60, -(2 ** 60), 123456789.98765433, 1e-300, -1e-300]
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = run(src, { optimize })
    for (const x of [...VALUES, ...more]) for (const f of ['one', 'minus', 'half']) is(m[f](x), host[f](x), `${f}(${Object.is(x, -0) ? '-0' : x}) at ${optimize}`)
    for (const [n, inc] of [[0, 0.1], [1000, 0.013], [1000, 0.5], [50, -0.37], [10, 1], [10, 2.5], [5, NaN]]) {
      is(m.phase(n, inc), host.phase(n, inc), `phase(${n}, ${inc}) at ${optimize}`)
      // (a dividend that writes as it is read: once)
      is(m.stepped(n, inc), host.stepped(n, inc), `stepped(${n}, ${inc}) at ${optimize}`)
    }
  }
  if (belowOpt(2)) return
  for (const optimize of levels(2, 3, 'speed')) {
    const text = wat(src, { optimize: { level: optimize, watr: false } })
    for (const f of ['one', 'minus', 'half', 'phase']) ok(!/\(f64\.div|call \$__rem/.test(funcWat(text, f)), `${f}: no division and no call at ${optimize}`)
  }
  ok(/call \$__rem/.test(funcWat(wat(src, { optimize: { level: 'size', watr: false } }), 'one')), 'the size tier keeps its one call')
})

// A Number a loop carries through a remainder by a constant (a checksum, a hash, a generator's
// state: `h = (h * 31 + a[i]) % 65521`) is a word where every value it takes is one. The proof
// holds it between zero and the divisor (type/interval-proof.js: zero is tried before the word's
// end for an end that moves toward it), an element of a typed array of integers read inside its
// count is its width's (summary typedReadRange), the binding the walk typed before it had its
// hull is stored as a word again (analyze/body-facts.js finalizeLocals), and a dividend no less
// than zero takes the unsigned remainder. Where a value may be a fraction, -0, the NaN of a miss
// or past a word, the binding stays the Number it is.
const fill = (ctor, value) => `const a = new ${ctor}(n); for (let i = 0; i < n; i++) a[i] = ${value}`
const BYTES = fill('Uint8Array', 'Math.imul(i + k, 2654435761) >>> 24')
const CARRIED_WORDS = {
  hash: [1, `${BYTES}; let h = 1; for (let i = 0; i < a.length; i++) h = (h * 31 + a[i]) % 65521; return h`],
  // (a dividend below twice its divisor takes no division: REDUCED below)
  sum: [0, `${BYTES}; let h = 0; for (let i = 0; i < a.length; i++) h = (h + a[i]) % 1000; return h`],
  adler: [0, `${BYTES}; let x = 1, y = 0; for (let i = 0; i < a.length; i++) { x = (x + a[i]) % 65521; y = (y + x) % 65521 } return y * 65536 + x`],
  shorts: [1, `${fill('Uint16Array', 'Math.imul(i + k, 2654435761) >>> 16')}; let h = 2; for (let i = 0; i < a.length; i++) h = (h * 3 + a[i]) % 46337; return h`],
  generator: [1, `let s = 7; for (let i = 0; i < n; i++) s = (s * 75 + 74) % 65537; return s + k`],
  fromZero: [1, `let s = 0; for (let i = 0; i < n; i++) s = (s * 75 + 74) % 65537; return s + k`],
  below: [0, `let h = 5; for (let i = 0; i < n; i++) h = (h + 3) % 6; return h + k`],
  // (by a negative divisor: the remainder by its magnitude, as the answers show)
  negated: [1, `${BYTES}; let h = 1; for (let i = 0; i < a.length; i++) h = (h * 31 + a[i]) % -65521; return h`],
  ring: [0, `let p = 0, s = 0; for (let i = 0; i < n; i++) { s += p; p = (p + 1) % 441 } return s + k`],
  stride: [0, `let p = 0, s = 0; for (let i = 0; i < n; i++) { s += p; p = (7 + p) % 441 } return s + k`],
  within: [0, `let s = 0; for (let i = 0; i < n; i++) s += ((i + k) & 255) % 300; return s`],
  power: [0, `let p = 0, s = 0; for (let i = 0; i < n; i++) { s += p; p = (p * 5 + 3) % 64 } return s + k`],
  // (a dividend that meets its divisor exactly, every few passes)
  exact: [0, `let h = 0, s = 0; for (let i = 0; i < n; i++) { h = (h + (i & 3) + 1) % 10; s += h } return s + k`],
  // (a step that may pass twice the divisor divides)
  twice: [1, `let p = 0, s = 0; for (let i = 0; i < n; i++) { s += p; p = (p + 442) % 441 } return s + k`],
}
// A dividend the proof holds below twice a constant divisor takes one test for its remainder, and one
// below the divisor none (emit/arithmetic.js): the test of a name stepped by a constant is a branch, which
// wraps on the name's own period, and of a dividend that takes in data a select. By a power of two the
// remainder is the dividend's low bits, whatever its size.
const TEST = /\(if\s+\(result i32\)\s+\(i32\.lt_u/, SELECT = /\(select\s+\(i32\.sub/
const MASK = /\(i32\.and/, NONE = { test: (f) => !TEST.test(f) && !SELECT.test(f) }
const REDUCED = { sum: SELECT, adler: SELECT, below: TEST, ring: TEST, stride: TEST, within: NONE, power: MASK, exact: SELECT }
const CARRIED_NUMBERS = {
  // (an exact negative multiple leaves -0, which no word holds)
  signed: `${fill('Int8Array', '(i * 7 + k) % 15 - 7')}; let h = 0; for (let i = 0; i < a.length; i++) h = (h * 3 + a[i]) % 7; return h`,
  fraction: `${BYTES}; let h = 1; for (let i = 0; i < a.length; i++) h = (h * 0.5 + a[i]) % 65521; return h`,
  minusZero: `${BYTES}; let h = -0; for (let i = 0; i < a.length; i++) h = (h + a[i]) % 9; return h`,
  past: `${BYTES}; let h = 1; for (let i = 0; i < a.length; i++) h = (h * 65536 + a[i]) % 65521; return h`,
  // (the read past the end is undefined: NaN from there on)
  miss: `${BYTES}; let h = 1; for (let i = 0; i <= a.length; i++) h = (h * 31 + a[i] + 1) % 65521; return h`,
  written: `${BYTES}; let h = 1; for (let i = 0; i < a.length; i++) { h = (h * 31 + a[i]) % 65521; if (i === k) h = 0.5 } return h`,
  wide: `${BYTES}; let h = 1; for (let i = 0; i < a.length; i++) h = (h * 31 + a[i]) % 2147483647; return h`,
  unsigned: `${fill('Uint32Array', 'Math.imul(i + k, 2654435761) >>> 0')}; let h = 1; for (let i = 0; i < a.length; i++) h = (h + a[i] + 1) % 65521; return h`,
  floats: `${fill('Float64Array', '(i + k) * 0.75')}; let h = 1; for (let i = 0; i < a.length; i++) h = (h + a[i]) % 65521; return h`,
}
test('remainder: a Number a loop carries through a remainder by a constant is a word', () => {
  const bodies = { ...Object.fromEntries(Object.entries(CARRIED_WORDS).map(([name, [, body]]) => [name, body])), ...CARRIED_NUMBERS }
  const src = Object.entries(bodies).map(([name, body]) => `export let ${name} = (n, k) => { ${body} }`).join('\n')
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = run(src, { optimize })
    for (const name of Object.keys(bodies)) for (const n of [0, 1, 2, 7, 300, 5000]) for (const k of [0, 3]) {
      const got = m[name](n, k), want = host[name](n, k)
      ok(Object.is(got, want), `${name}(${n}, ${k}) at ${optimize}: ${Object.is(got, -0) ? '-0' : got}, the host ${Object.is(want, -0) ? '-0' : want}`)
    }
  }
  if (belowOpt(2)) return
  for (const optimize of levels(2, 3, 'speed')) {
    const text = wat(src, { optimize: { level: optimize, watr: false } })
    for (const [name, [count]] of Object.entries(CARRIED_WORDS)) {
      const f = funcWat(text, name)
      ok(!/\(f64\.div|call \$__rem/.test(f), `${name}: no float division and no call at ${optimize}`)
      // (a loop bounded by a parameter is written twice, for a counter that is a word and one that is not)
      ok((f.match(/\(i32\.rem_u/g) || []).length >= count, `${name}: the unsigned remainder of words at ${optimize}`)
      ok(!/\(i32\.rem_s|\(i64\.rem_/.test(f), `${name}: no other remainder at ${optimize}`)
      if (!(name in REDUCED)) continue
      ok(!/\(i32\.rem_u/.test(f), `${name}: no division at ${optimize}`)
      ok(REDUCED[name].test(f), `${name}: its form at ${optimize}`)
    }
  }
  // (the lowering counts with the division's by a constant: off with it)
  const off = funcWat(wat(src, { optimize: { level: 2, watr: false, intDivLower: false } }), 'ring')
  ok(/\(i32\.rem_u/.test(off), 'intDivLower: false keeps the remainder')
})

// A remainder written back to a name its dividend adds (`ph = (ph + inc) % 1`, an oscillator's phase;
// `pos = (pos + step) % 4096`, a table's) is a wrap: what the remainder left is below the divisor, so
// the next dividend is as near it as the step is small, and two compares the predictor holds answer
// it, the dividend itself or one subtraction (emit/shared.js wrapsOf, emit/arithmetic.js '%'). The
// division, or the truncation and the sign's copy, stood on the path the phase carries from round to
// round: 12.7 and 20.9 ms for 2.4 million rounds on an Apple M4 Max where Node ran 10.4, and 2.0 and 1.8
// as compares. A remainder of what the data holds keeps its form: no branch to miss, and its lanes
// (`v % 1` over data in -3..3 ran 0.56 ms as the form and 1.07 under the compares). A name the round
// declares and hands to the carried one as its one read (`const next = (ph + inc) % 1; ph = next`) is the
// same write: 14.6 ms for those 2.4 million rounds as the form, 2.1 as compares.
const WRAPS = {
  phase: 'ph = (ph + inc) % 1',
  handed: 'const next = (ph + inc) % 1; ph = next',
  table: 'ph = (ph + inc) % 4096',
  odd: 'ph = (inc + ph - 0) % 441',
  stepped: 'ph += inc; ph = ph % 1',
  never: 'ph = ((ph + inc) % 1 + 1) % 1',
  moved: 'ph = (ph + inc * (1 + 0.5 * x[i & 7])) % 1',
  back: 'ph = (inc - ph) % 3',
}
const NO_WRAPS = {
  data: 'const v = x[i & 7] * inc; ph += v % 1',
  // (written back to its name, a name the loop's body declares: a value of its own each round)
  fresh: 'let v = x[i & 7] * inc; if (i & 1) v = (v + 1) % 1; ph += v',
  scaled: 'ph = (ph * 3 + inc) % 1',
  kept: 'const next = (x[i & 7] + inc) % 1; ph = next',
}
const WRAP = /\(if\s+\(result f64\)\s+\(f64\.lt\s+\(f64\.abs/g
test('remainder: a remainder written back to a name its dividend adds is two compares', () => {
  const bodies = { ...WRAPS, ...NO_WRAPS }
  const src = Object.entries(bodies).map(([name, body]) => `export let ${name} = (ph, inc, n) => {
    const x = new Float64Array(8); for (let i = 0; i < 8; i++) x[i] = i / 4 - 1
    let s = 0; for (let i = 0; i < n; i++) { ${body}; s += ph } return n < 3 ? ph : s + ph }`).join('\n')
  const host = oracle(src)
  const cases = [[0, 0.013], [0.5, 0.75], [-0.25, -0.3], [0, 37.25], [3, 440.5], [0, 9000.5], [30000.5, 0.25], [-1, 0], [-4096, 0], [-441, 0], [1, 0], [4096, -8192],
    [-0, -0], [0, -0], [NaN, 1], [1, NaN], [1, Infinity], [-Infinity, 1], [2 ** 60, 1], [-(2 ** 60), 0.5], [0, 2 ** 53], [5e-324, 0], [0.9999999999999999, 1.1102230246251565e-16],
    [4095.999999999999, 4096], [-4095.999999999999, -4096], [8191.999999999999, 0], [8192, 0], [-8192, 0], [881.5, 0], [882, 0], [1.9999999999999998, 0], [2, 0], [-2, 0]]
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = run(src, { optimize })
    for (const name of Object.keys(bodies)) for (const [ph, inc] of cases) for (const n of [1, 2, 3, 700]) {
      const got = m[name](ph, inc, n), want = host[name](ph, inc, n)
      ok(Object.is(got, want), `${name}(${Object.is(ph, -0) ? '-0' : ph}, ${Object.is(inc, -0) ? '-0' : inc}, ${n}) at ${optimize}: ${Object.is(got, -0) ? '-0' : got}, the host ${Object.is(want, -0) ? '-0' : want}`)
    }
  }
  if (belowOpt(2)) return
  for (const optimize of levels(2, 3, 'speed')) {
    const text = wat(src, { optimize })
    // (a loop bounded by a parameter is written twice, for a counter that is a word and one that is not)
    for (const name of Object.keys(WRAPS)) ok((funcWat(text, name).match(WRAP) || []).length >= (name === 'never' ? 4 : 2), `${name}: the compares at ${optimize}`)
    for (const name of Object.keys(NO_WRAPS)) is((funcWat(text, name).match(WRAP) || []).length, 0, `${name}: no compare at ${optimize}`)
  }
  is((funcWat(wat(src, { optimize: 'size' }), 'phase').match(WRAP) || []).length, 0, 'the size tier keeps its one path')
  // (and no loop about the write carries nothing: a function's own wrap of its argument is its caller's data)
  is((funcWat(wat('export let once = (v, k) => { if (k > 0) v = (v + k) % 1; return v }', { optimize: 2 }), 'once').match(WRAP) || []).length, 0, 'outside a loop, no compare')
})

// Integers from 2^53 up to 2^64 take the remainder of the two as integers (module/core.js `__rem_div`):
// a generator's `(s * 1103515245 + 12345) % 2147483648` in numbers, whose product passes what a number
// holds whole. Exact: the dividend is an integer there, and the remainder a number as every remainder
// of two numbers is. The long division ran 130 ms for 2.4 million draws on an Apple M4 Max (Node 110),
// the integers' 30.
test('remainder: integers from 2^53 to 2^64 take the integer remainder', () => {
  const lcg = `${src}\nexport let lcg = (s, n) => { let t = 0; for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) % 2147483648; t += s } return t + s }`
  const host = oracle(lcg)
  const EDGES = [2 ** 53, 2 ** 53 + 2, 2 ** 60 + 2 ** 20, 2 ** 63 - 1024, 2 ** 63, 2 ** 63 + 2048, 2 ** 64 - 2048, 2 ** 64, 2 ** 64 + 4096, 2 ** 66, 1e19, 1e20, 1e22]
  const DIVISORS = [1, 2, 3, 7, 1000, 65521, 2147483647, 2147483648, 4294967296, 2 ** 53 - 1, 2 ** 53 + 2, 2 ** 62, 2 ** 63, 2 ** 64 - 2048, 2 ** 64, 2.5, 0.75, 1e19]
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = run(lcg, { optimize })
    let r = 2463534242, bad = 0
    const rnd = () => (r = (Math.imul(r, 1664525) + 1013904223) >>> 0) / 4294967296
    const check = (x, y) => { if (!Object.is(m.rem(x, y), x % y) && bad++ < 5) is(m.rem(x, y), x % y, `${x} % ${y} at ${optimize}`) }
    for (const a of EDGES) for (const b of DIVISORS) for (const [x, y] of [[a, b], [-a, b], [a, -b], [-a, -b]]) check(x, y)
    for (let i = 0; i < 6000; i++) {
      const a = Math.floor(rnd() * 2 ** 53) * 2 ** Math.floor(rnd() * 14) * (rnd() < 0.5 ? -1 : 1)
      const b = Math.max(1, Math.floor(rnd() * 2 ** Math.floor(rnd() * 54)) * 2 ** Math.floor(rnd() * 12)) * (rnd() < 0.3 ? -1 : 1)
      check(a, b); check(a, b + 0.5)
    }
    is(bad, 0, `no pair disagrees at ${optimize}`)
    for (const [s, n] of [[1, 1], [1, 1000], [2147483647, 50], [0.5, 20], [-7, 20], [2 ** 40, 20]]) is(m.lcg(s, n), host.lcg(s, n), `lcg(${s}, ${n}) at ${optimize}`)
  }
  if (belowOpt(2)) return
  ok(/\(i64\.rem_u/.test(funcWat(wat(src, { optimize: 2 }), '__rem_div')), 'the kernel divides them as integers')
})

// The bound of a dividend with no hull is its writes' (compile/emit/arithmetic.js i32Magnitude). A write stands where it
// stands: the range a branch holds a name in, read where the branch asks, bounded `z * z` written for a `z` of 1e30.
test('remainder: a bound read off a write takes no range of the branch that asks', () => {
  const src = `export let earlier = (x) => { let z = Math.floor(x), y = 0; for (let i = 0; i < 2; i++) { if (z >= 0 && z < 10) return y % 7; y = z * z; z = i + 3 } return -1 }
    export let digits = (x) => { let z = Math.floor(x), y = z * 3, r = 0; for (let i = 0; i < 3; i++) { if (z >= 0 && z < 100) r = r * 10 + y % 7; y = z * z; z = Math.floor(z / 1e15) } return r }
    export let head = (x) => { const n = Math.floor(x); let r = 0; if (n >= 0 && n < 10) { r = (r * 3 + n) % 7 } for (let i = 0; i < n; i++) { const j = i * i * i; r = (r * 3 + j % 7) % 1000 } return r }`
  for (const optimize of levels(0, 1, 2, 3, true, 'size', 'speed')) {
    const got = run(src, { optimize }), want = oracle(src)
    for (const x of [0, 5, 12, 123456789012, 1e18 + 4096, 1e30]) for (const name of ['earlier', 'digits']) is(got[name](x), want[name](x), `${name}(${x}) at ${optimize}`)
    // (a cube of the counter passes 2^63 where the loop is long, no bound of the short one's branch)
    for (const x of [5, 12, 2.5e6]) is(got.head(x), want.head(x), `head(${x}) at ${optimize}`)
  }
})

// Each read of such a name asked every write of it, each write that reads it back asked them all again, four deep: 120
// writes of three names that read one another are 120^4 walks of the body a remainder, hours of them; now one a name.
test('remainder: names written many times over one another are read once', () => {
  const step = (h, g, i) => `${h} = (${h} * 31 + ${g} + a[${i % 8}] % 13) % 1000003`
  const body = Array.from({ length: 120 }, (_, i) => [step('h', 'g', i), step('g', 'k', i + 1), step('k', 'h', i + 2)].join('; ')).join('\n')
  const src = `const a = new Uint32Array([3, 1, 4, 1, 5, 9, 2, 6])\nexport let f = (n) => { let h = n | 0, g = 1, k = 2; for (let i = 0; i < 3; i++) { ${body} } return h * 7 + g * 3 + k }`
  for (const optimize of levels(0, 2)) is(run(src, { optimize }).f(11), oracle(src).f(11), `at ${optimize}`)
})
