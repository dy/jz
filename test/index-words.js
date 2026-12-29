// Element indices and conversions the speed tier computes in integer registers:
// a loop over module-level dimensions (`while (y < H - 1)`, `a[y * W + x]`), a key
// with one product among its terms, ToInt32 tested against the 32-bit range, and
// a tone map that skips its costly arm where no pixel takes it. Each answers
// what the source answers, at every number the edges reach.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import parseWat from 'watr/parse'
import compileWat from 'watr/compile'
import { guardToInt32 } from '../src/optimize/to-int32.js'
import { levels } from './_matrix.js'
import { funcWat, oracle, wat, jz } from './util.js'

const EDGES = [0, -0, 0.5, -0.5, 1.9999, -1.9999, 2147483647, 2147483648, -2147483648, -2147483649,
  4294967295.5, 4294967296, 4294967301, -4294967301, 2 ** 51 - 0.5, 2 ** 51, -(2 ** 51) + 0.5, -(2 ** 51),
  2 ** 52 + 1, 2 ** 53, -(2 ** 53), 2 ** 63, 1e300, -1e300, Infinity, -Infinity, NaN]

test('index words: a stencil over module dimensions answers as JS and runs in lanes', () => {
  const src = `let W = 0, H = 0, R, I
    export let resize = (w, h) => { W = w; H = h; R = new Float64Array(w * h > 0 ? w * h : 0); I = new Float64Array(w * h > 0 ? w * h : 0)
      for (let k = 0; k < R.length; k++) I[k] = (k * 7) % 13 }
    export let step = () => {
      let y = 1
      while (y < H - 1) {
        let x = 1
        while (x < W - 1) { let c = y * W + x; R[c] = R[c] + I[c - W] + I[c + W] + I[c - 1] + I[c + 1] - 4 * I[c]; x++ }
        y++
      }
      let s = 0; for (let k = 0; k < R.length; k++) s += R[k] * (k % 5)
      return s
    }`
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const [w, h] of [[8, 6], [17, 3], [3, 3], [1, 9], [9, 1], [0, 4], [6.5, 4], [5, 4.5]]) {
      got.resize(w, h); host.resize(w, h)
      is(got.step(), host.step(), `O${optimize} ${w}×${h}`)
    }
  }
  ok(/f64x2/.test(wat(src, { optimize: 'speed' })), 'the interior runs two cells a step')
})

test('index words: a key with one product reads and writes the element JS names', () => {
  const src = `let a = new Float64Array(64)
    for (let k = 0; k < 64; k++) a[k] = k + 0.5
    export let get = (y, w, x) => { y = y | 0; w = w | 0; x = x | 0; return a[y * w + x] }
    export let put = (y, w, x) => { y = y | 0; w = w | 0; x = x | 0; a[y * w - x] = 99; let s = 0; for (let k = 0; k < 64; k++) s += a[k]; a.fill(1); return s }`
  const cases = [[0, 0, 0], [3, 8, 5], [7, 8, 7], [8, 8, 0], [-1, 8, 9], [1, -8, 70], [65536, 65536, 0], [65536, 65536, 5],
    [2147483647, 2147483647, 1], [-2147483648, -2147483648, 0], [-2147483648, 2147483647, 63], [46341, 46341, -2147483648], [4294967, 1000, 0]]
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const [y, w, x] of cases) {
      is(got.get(y, w, x), host.get(y, w, x), `O${optimize} get ${y}*${w}+${x}`)
      is(got.put(y, w, x), host.put(y, w, x), `O${optimize} put ${y}*${w}-${x}`)
    }
  }
})

// The speed tier's ToInt32 of a number of unknown range adds 1.5·2^52 to its
// truncation and tests the sum's exponent (optimize/to-int32.js): the integer
// test takes no floating-point instruction of its own, where a test of the
// magnitude took two.
test('index words: ToInt32 answers at every edge with its 32-bit test first', () => {
  const src = `export let t = (x) => x | 0
    export let m = (x) => (x * 1.5) | 0
    export let pack = (r, g, b) => (255 << 24) | ((b | 0) << 16) | ((g | 0) << 8) | (r | 0)`
  // (the add is read by its literal, kept inline: the speed tier pools float literals otherwise)
  const guarded = wat(src, { optimize: { level: 'speed', poolFloats: false } })
  ok(/6755399441055744[\s\S]*?\(i64\.const 52\)[\s\S]*?\(i64\.const 1075\)/.test(guarded), 'the speed tier adds, then tests the sum\'s exponent')
  ok(!/f64\.abs/.test(guarded), 'no test of the magnitude')
  ok(!/f64\.abs|i64\.shr_u/.test(wat(src, { optimize: 'size' })), 'the size tier keeps the single exact form')
  // (`|0` saturates past 2^63 by design, src/ir/numeric.js toI32: the edges below it)
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const x of EDGES.filter(x => !(Math.abs(x * 1.5) >= 2 ** 63) || !Number.isFinite(x))) {
      is(got.t(x), host.t(x), `O${optimize} ${x} | 0`)
      is(got.m(x), host.m(x), `O${optimize} (${x} * 1.5) | 0`)
      is(got.pack(x, -x, x / 3), host.pack(x, -x, x / 3), `O${optimize} pack ${x}`)
    }
  }
})

// x64's `roundsd` keeps the upper half of its destination, so it waits on whatever last
// wrote that register, and V8 picks it with no regard to that: in a resampler's loop,
// the sample the iteration before stored. The phase outlives its word (its fraction
// reads it), so the add rounded it into another register and each index waited a whole
// sample's evaluation; resample ran 2.4× slower on every x64 model measured, none of it
// on arm64.
test('index words: ToInt32 rounds a number it does not consume through a value that dies there', () => {
  const src = `export let run = (x, n) => {
      let s = 0, p = x
      for (let k = 0; k < n; k++) { const i = p | 0; s += i + (p - i); p += 0.7317314443021356 }
      return s
    }
    let a = new Float64Array(1)
    export let seed = (x) => { a[0] = x }
    export let next = () => { a[0] = (a[0] + 1831565813) | 0; return a[0] }`
  const speed = { optimize: { level: 'speed', poolFloats: false } }
  const run = funcWat(wat(src, speed), 'run'), next = funcWat(wat(src, speed), 'next')
  ok(/\(f64\.sub\s*\(f64\.const 6755399441055744\)\s*\(f64\.trunc\s*\(f64\.neg/.test(run), 'the phase is rounded through its negation')
  ok(!/\(f64\.trunc\s*\(local\.(get|tee)/.test(run), 'no rounding of a register the phase still holds')
  ok(/\(f64\.add\s*\(local\.tee \S+\s*\(f64\.trunc/.test(next) && !/f64\.neg/.test(next), 'a sum made for its word is truncated where it dies, its local the truncation')
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const x of EDGES.filter(x => !(Math.abs(x) >= 2 ** 63) || !Number.isFinite(x))) {
      is(got.run(x, 3), host.run(x, 3), `O${optimize} run(${x}, 3)`)
      got.seed(x), host.seed(x)
      is(got.next(), host.next(), `O${optimize} (${x} + 1831565813) | 0`)
    }
  }
})

// The speed tier takes an integer's word without a conversion: within ±2^51 its
// truncation plus 1.5·2^52 holds it in the low bits (wordTruncation: 'add').
// Each place a word is taken answers as JS past that range too: an element
// key's test, a bounded ToInt32, 64-bit arithmetic and a key past the word.
test('index words: words by the add answer at every edge', () => {
  const src = `let a = new Int32Array(8)
    for (let i = 0; i < 8; i++) a[i] = i * 10 + 1
    export let get = (k) => a[k]
    export let put = (k, v) => { a[k] = v; return a[k & 7] }
    export let clamp = (x) => { let v = x; if (v > 1) v = 1; if (v < 0) v = 0; return (v * 255) | 0 }
    export let near = (x) => { let s = 0; for (let i = 0; i < 4; i++) s = (s + (x + i) * 3) | 0; return s }
    export let spiral = (dx, dy) => {
      let ax = dx, ay = dy
      if (ax < 0) ax = -ax
      if (ay < 0) ay = -ay
      let k = ax > ay ? ax : ay
      if (k === 0) return 1
      let pos = dy === k ? 6 * k + dx + k - 1 : dx === k ? k - 1 - dy : 4 * k + dy + k - 1
      return (2 * k - 1) * (2 * k - 1) + 1 + pos
    }`
  ok(/6755399441055744/.test(wat(src, { optimize: 'speed' })), 'the speed tier adds')
  for (const optimize of levels(2, 'speed')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const x of EDGES) {
      is(got.get(x), host.get(x), `O${optimize} a[${x}]`)
      // (`k & 7` saturates past 2^63 by design, as `|0` does)
      if (Math.abs(x) < 2 ** 63 || !Number.isFinite(x)) is(got.put(x, 7), host.put(x, 7), `O${optimize} a[${x}] = 7`)
      is(got.clamp(x), host.clamp(x), `O${optimize} clamp ${x}`)
      if (Math.abs(x) < 2 ** 62 || !Number.isFinite(x)) is(got.near(x), host.near(x), `O${optimize} near ${x}`)
      for (const y of [0, -3, x | 0]) is(got.spiral(x | 0, y), host.spiral(x | 0, y), `O${optimize} spiral ${x | 0}, ${y}`)
    }
  }
})

// After watr the lowering reads each function's intervals (optimize/to-int32.js): a
// number they keep within ±2^51 and never NaN takes the add with no magnitude test,
// an integer takes it with no truncation, and a saturating truncation they keep
// inside the word takes it too.
test('index words: a bounded ToInt32 after watr takes the add with no test', () => {
  const src = `(module (func $f (export "f") (param $x f64) (result i32) (local $t f64) (local $i i32) (local $s i32)
    (block $out (loop $l
      (br_if $out (i32.ge_s (local.get $i) (i32.const 96)))
      (local.set $s (i32.add (local.get $s)
        (select (i32.wrap_i64 (i64.trunc_sat_f64_s (local.tee $t (f64.add (f64.floor (f64.mul (f64.convert_i32_s (local.get $i)) (f64.const 0.13))) (f64.const 71)))))
          (i32.const 0) (f64.ne (local.get $t) (f64.const inf)))))
      (local.set $s (i32.add (local.get $s) (i32.trunc_sat_f64_s (f64.mul (f64.convert_i32_s (local.get $i)) (f64.const -2.5)))))
      (local.set $s (i32.xor (local.get $s)
        (select (i32.wrap_i64 (i64.trunc_sat_f64_s (local.tee $t (f64.add (local.get $x) (f64.convert_i32_s (local.get $i))))))
          (i32.const 0) (f64.ne (local.get $t) (f64.const inf)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (local.get $s)))`
  const before = new WebAssembly.Instance(new WebAssembly.Module(compileWat(parseWat(src)))).exports.f
  const ir = guardToInt32(parseWat(src), true)
  const text = JSON.stringify(ir)
  is((text.match(/"i64\.shr_u"/g) || []).length, 1, 'only the unbounded number keeps its exponent test')
  is((text.match(/6755399441055744/g) || []).length, 3, 'the two bounded ones take the add, as does the tested one')
  is((text.match(/"f64\.trunc"/g) || []).length, 2, 'the floor plus 71 takes it with no truncation')
  ok(!/i32\.trunc_sat_f64_s/.test(text), 'the saturating truncation the interval keeps in the word is the add')
  const after = new WebAssembly.Instance(new WebAssembly.Module(compileWat(ir))).exports.f
  for (const x of EDGES) is(after(x), before(x), `f(${x})`)
})

// A module bound the loop also reads past its test (`f[k * n + c]` under
// `while (c < n)`, a lattice's collide step) keeps its int32 alias: the index
// is integer arithmetic, not a product of numbers.
test('index words: a module bound read in the body keys its elements in words', () => {
  const src = `let n = 0, f, solid
    export let init = (w, h) => { n = w * h; f = new Float64Array(9 * n); solid = new Uint8Array(n)
      for (let i = 0; i < 9 * n; i++) f[i] = (i % 13) * 0.5; solid[3] = 1 }
    export let step = () => {
      let c = 0, s = 0
      while (c < n) {
        if (solid[c] === 0) { let k = 0; while (k < 9) { s += f[k * n + c]; k++ } }
        c++
      }
      return s
    }`
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const m of [got, host]) m.init(7, 5)
    is(got.step(), host.step(), `O${optimize} step`)
  }
  const loops = []
  const walk = n => { if (!Array.isArray(n)) return; if (n[0] === 'loop') loops.push(n); n.forEach(walk) }
  walk(parseWat(funcWat(wat(src, { optimize: 'speed' }), 'step')))
  const has = (n, op) => Array.isArray(n) && (n[0] === op || n.some(c => has(c, op)))
  const inner = loops.filter(l => !l.slice(1).some(c => has(c, 'loop')))
  ok(inner.some(l => has(l, 'f64.load') && !has(l, 'f64.mul')), 'a row of elements read by an integer key')
})

test('index words: a sum with one product under a saturating truncation keeps its element', () => {
  const src = `let a = new Float64Array(32), ky = new Int32Array(4), kx = new Int32Array(4)
    for (let k = 0; k < 32; k++) a[k] = k * 3 + 1
    export let gather = (y, x, dy, dx, w) => {
      y = y | 0; x = x | 0; w = w | 0; ky[0] = dy; kx[0] = dx
      let s = 0, k = 0
      while (k < 2) { let yy = y + ky[k], xx = x + kx[k]; s += a[yy * w + xx]; k++ }
      return s
    }`
  const cases = [[1, 2, 0, 0, 8], [3, 7, 1, -1, 8], [0, 0, -1, 0, 8], [2147483647, 0, 1, 0, 2147483647], [-2147483648, 5, -1, 0, 65536],
    [65536, 0, 0, 0, 65536], [1, 31, 0, 1, 0], [0, -2147483648, 0, -1, 1]]
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const c of cases) is(got.gather(...c), host.gather(...c), `O${optimize} gather ${c}`)
  }
})

test('index words: a while bound of stable names converts like the loop it copies', () => {
  const src = `let N = 0
    export let setN = (n) => { N = n }
    export let span = (xs) => { let s = 0, i = 0; while (i < N - 1) { s += xs[i + 1] - xs[i]; i++ } return s }
    export let count = (n) => { let c = 0, i = 0; while (i <= 2 * n + 1) { c++; i++ } return c }`
  const xs = Float64Array.from({ length: 40 }, (_, k) => (k * 37) % 23)
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    // (a bound past the array reads undefined: NaN, as JS sums it)
    for (const n of [0, 1, 2, 2.5, 7, 40, 45.5, -3, NaN, -Infinity, -(2 ** 31) - 5, -0]) {
      got.setN(n); host.setN(n)
      is(got.span(xs), host.span(xs), `O${optimize} span N=${n}`)
      is(got.count(n), host.count(n), `O${optimize} count n=${n}`)
    }
  }
})

test('index words: a tone map skips its log where no pixel of a pair takes it', () => {
  const src = `let dens, px, n = 0
    export let resize = (w, h) => { n = w * h; dens = new Uint32Array(n); px = new Uint32Array(n) }
    export let fill = (every) => { for (let i = 0; i < n; i++) dens[i] = i % every === 0 ? 1 + (i & 63) : 0 }
    export let frame = (pr, ir) => {
      let i = 0
      while (i < n) {
        let d = dens[i]
        if (d === 0) px[i] = 0xff000000
        else { let v = (Math.log(d + 1.0) * 44.0) / 255.0; if (v > 1.0) v = 1.0; let r = (pr + (ir - pr) * v) | 0; px[i] = (255 << 24) | (r << 16) | (r << 8) | r }
        i++
      }
      let h = 0; for (let k = 0; k < n; k++) h = (h * 31 + px[k]) | 0
      return h
    }`
  const w = wat(src, { optimize: 'speed' })
  ok(/math\.log_v/.test(w), 'the map runs two pixels a step')
  const lanes = jz(src, { optimize: 'speed' }).exports, scalar = jz(src, { optimize: 'speed', noSimd: true }).exports
  for (const [width, height] of [[16, 8], [7, 3], [1, 1]]) for (const every of [1, 2, 3, 10, 1000]) {
    lanes.resize(width, height); scalar.resize(width, height); lanes.fill(every); scalar.fill(every)
    is(lanes.frame(0, 235), scalar.frame(0, 235), `${width}×${height} every ${every}`)
  }
})

test('index words: a tone map wraps each lane past 2^31 as ToInt32 does, and reads and writes a Float32Array', () => {
  // the lanes truncate within the 32-bit range and take the exact form past it
  const wrap = `let dens, px, n = 0
    export let resize = (w) => { n = w; dens = new Uint32Array(n); px = new Uint32Array(n); for (let i = 0; i < n; i++) dens[i] = i % 11 }
    export let frame = (k) => {
      let i = 0
      while (i < n) { let d = dens[i]; let v = d * k + 0.5; px[i] = (255 << 24) | ((v | 0) & 0xffffff); i++ }
      let h = 0; for (let j = 0; j < n; j++) h = (h * 31 + px[j]) | 0
      return h
    }`
  ok(/f64x2/.test(wat(wrap, { optimize: 'speed' })), 'the map runs two pixels a step')
  const got = jz(wrap, { optimize: 'speed' }).exports, host = oracle(wrap)
  for (const n of [64, 7, 1]) {
    got.resize(n); host.resize(n)
    for (const k of [1, 1e6, 3e9, -7e9, 1e12, NaN, Infinity]) is(got.frame(k), host.frame(k), `n=${n} k=${k}`)
  }
  // an exposure buffer fades in place and composites (swarm, lorenz)
  const ink = `let px, ink, n = 0
    export let resize = (w) => { n = w; px = new Uint32Array(n); ink = new Float32Array(n); for (let i = 0; i < n; i++) ink[i] = (i % 97) / 50 - 0.3 }
    export let frame = (pr, ir) => {
      let i = 0
      while (i < n) { let e = ink[i] * 0.996; ink[i] = e; let v = e < 1.0 ? e * 0.55 : 0.55; let r = (pr + (ir - pr) * v) | 0; px[i] = (255 << 24) | (r << 16) | r; i++ }
      let h = 0; for (let j = 0; j < n; j++) h = (h * 31 + px[j] + ((ink[j] * 1e6) | 0)) | 0
      return h
    }`
  ok(/f64x2\.promote_low_f32x4/.test(wat(ink, { optimize: 'speed' })), 'the exposure reads two floats a step')
  const lanes = jz(ink, { optimize: 'speed' }).exports, scalar = oracle(ink)
  for (const n of [33, 2, 1]) {
    lanes.resize(n); scalar.resize(n)
    for (const [pr, ir] of [[0, 235], [235, 0], [3e9, -3e9]]) for (let f = 0; f < 3; f++) is(lanes.frame(pr, ir), scalar.frame(pr, ir), `n=${n} ${pr}→${ir} frame ${f}`)
  }
})

test('index words: clamped neighbours of a row-major cell read the elements JS names', () => {
  // `hf[qx > 0 ? i - 1 : i]`: each arm a word key; `i = py * W + qx` a word the guard proved
  const src = `let W = 0, H = 0, hf, out
    export let resize = (w, h) => { W = w; H = h; let n = w * h > 0 ? Math.floor(w * h) : 0
      hf = new Float64Array(n); out = new Float64Array(n); for (let k = 0; k < n; k++) hf[k] = (k * 7) % 13 }
    export let frame = () => {
      let py = 0
      while (py < H) {
        let qx = 0
        while (qx < W) {
          let i = py * W + qx
          let gl = hf[qx > 0 ? i - 1 : i], gr = hf[qx < W - 1 ? i + 1 : i]
          let gu = hf[py > 0 ? i - W : i], gd = hf[py < H - 1 ? i + W : i]
          out[i] = (gr - gl) * 0.5 + (gd - gu) * 0.5 + hf[i]
          qx++
        }
        py++
      }
      let s = 0; for (let k = 0; k < out.length; k++) s += out[k] * (k % 7)
      return s
    }`
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const [w, h] of [[9, 5], [1, 7], [7, 1], [2, 2], [0, 3], [4.5, 3], [3, 4.5], [17, 9]]) {
      got.resize(w, h); host.resize(w, h)
      is(got.frame(), host.frame(), `O${optimize} ${w}×${h}`)
    }
  }
})

// A key made of parameters every call passes an integral Number (a floor, a
// remainder of one by a literal, a clamp of one by `Math.min`/`Math.max`, an
// integer element or its miss) is integral in the helper: one truncation and a
// NaN test where a key of unknown fraction runs the full test.
test('index words: a parameter every call passes an integral number keys typed arrays as one', () => {
  const lib = `const tbl = new Uint8Array(400), offs = new Int32Array(41)
    for (let i = 0; i < 400; i++) tbl[i] = (i * 7) % 13
    for (let i = 0; i < 41; i++) offs[i] = i * 9
    const cell = (h, v, C) => {
      const n = tbl[h * 9 + v]
      if (C <= 0) return n
      const c0 = Math.floor(C / 2 - 1)
      if (c0 < 0) return tbl[offs[h] + v] * C
      if (c0 >= n) return tbl[(offs[h] + n) * 2 % 400] + C
      return tbl[(offs[h] + c0) * 2] + tbl[(offs[h] + c0) * 2 + 1] * (C - c0)
    }
    const corner = (h, v, C, alt) => {
      const k = tbl[h * 9 + v] ? h : tbl[alt * 9 + v] ? alt : -1
      if (k < 0) return 0.5
      const a = cell(k, v, C), b = cell(k, Math.min(8, v + 1), C * 0.5)
      return a * 3 + b
    }
    export let f = (x, C) => {
      const h0 = ((Math.floor(x) % 40) + 40) % 40, h1 = (h0 + 1) % 40
      const v0 = Math.max(0, Math.min(8, Math.floor(x / 5) - 1)), v1 = Math.min(8, v0 + 1)
      return corner(h0, v0, C, h1) + corner(h1, v0, C, h0) + corner(h0, v1, C, h1) + corner(h1, v1, C, h0)
    }`
  const frac = lib + `
    export let g = (x, C) => corner(x / 3, 1, C, 2) + corner(2, 1, C, x)`
  const xs = [-1e9, -41, -3.5, -0, 0, 0.5, 1, 2.75, 5, 9, 39.999, 40, 77.5, 360, 2 ** 31, 2 ** 53, 1e300, Infinity, -Infinity, NaN]
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(lib, { optimize }).exports, host = oracle(lib)
    const gotF = jz(frac, { optimize }).exports, hostF = oracle(frac)
    for (const x of xs) for (const C of [-1, 0, 1.5, 3, 7.25, 30, NaN]) {
      is(got.f(x, C), host.f(x, C), `O${optimize} f(${x}, ${C})`)
      is(gotF.g(x, C), hostF.g(x, C), `O${optimize} g(${x}, ${C})`)
    }
  }
  // (the full key test's magic constant inline, not read from the speed tier's float pool)
  const word = /6755399441055744/, speed = { optimize: { level: 'speed', poolFloats: false } }
  ok(!word.test(funcWat(wat(lib, speed), 'corner')), 'the integral keys take one truncation')
  ok(word.test(funcWat(wat(frac, speed), 'corner')), 'a call passing a fraction keeps the full key test')
})

test('index words: a typed element in a key sum may miss, and its NaN keys no element', () => {
  // (`offs[h] + v` with `v` an integer: the key is an integer only where `offs[h]` hits;
  // a fractional `h` misses, NaN plus `v` names no element, not element 0)
  const src = `const tbl = new Uint8Array(400), offs = new Int32Array(41)
    for (let i = 0; i < 400; i++) tbl[i] = (i * 7) % 13 + 1
    for (let i = 0; i < 41; i++) offs[i] = i * 9
    const read = (h, v, C) => { const c0 = Math.floor(C / 2 - 1); if (c0 < 0) return tbl[offs[h] + v] * C; return 0 }
    const pick = (h, v, C) => read(h, v, C) * 3 + read(h, Math.min(8, v + 1), C * 0.5)
    export let g = (x, C) => pick(x / 3, 1, C)`
  const host = oracle(src)
  for (const optimize of levels(0, 1, 2, 'speed')) {
    const { g } = jz(src, { optimize }).exports
    for (const [x, C] of [[1, 1.5], [3, 1.5], [6, 1], [2, 0.5], [120, 1.5]]) ok(Object.is(g(x, C), host.g(x, C)), `O${optimize} g(${x}, ${C}): ${g(x, C)} for ${host.g(x, C)}`)
  }
})

// A key of unknown range is an element's index where its word converts back to it, and a
// word that does not names none: the word needs no exact truncation past the test
// (optimize/to-int32.js exactKeys). watr gives the word and the answer slots other values
// use too, so the proof goes by what each write reaches, not by the slot's every use.
test('index words: each key of a function takes the short word, whatever its slot held before', () => {
  const src = `let xs = [1.5, 2.5, 3.5, 4.5], ys = [5, 6, 7, 8]
    export let pick = (i, j, k) => { let s = 0; const a = xs[i]; if (a > 2) s = xs[j] + ys[k]; else s = ys[j] - xs[k]; return s + ys[i] }
    export let swap = (i, j) => { const a = xs[i], b = xs[j]; xs[i] = b; xs[j] = a; return a - b * 2 }`
  const text = wat(src, { optimize: { level: 'speed', poolFloats: false } })
  for (const f of ['pick', 'swap']) {
    const body = funcWat(text, f)
    ok(/6755399441055744/.test(body) && !/i64\.trunc_sat_f64_s/.test(body), `${f}: no key keeps the 64-bit truncation`)
  }
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const x of [1, 3, ...EDGES]) for (const [y, z] of [[0, 1], [x, 2], [2, x], [x, x]]) {
      is(got.pick(x, y, z), host.pick(x, y, z), `O${optimize} pick(${x}, ${y}, ${z})`)
      // (a store under a key that is no index would add a property)
      if (Number.isInteger(x) && x >= 0 && x < 4) is(got.swap(x, z & 3), host.swap(x, z & 3), `O${optimize} swap(${x}, ${z & 3})`)
    }
  }
})

test('index words: a key whose word or answer is read elsewhere keeps the exact truncation', async () => {
  const key = (x) => `(local.set $h (f64.eq (f64.convert_i32_s (local.tee $w (i32.wrap_i64 (i64.trunc_sat_f64_s ${x})))) ${x}))`
  const X = '(local.get $x)', Y = '(local.get $y)', PICK = '(select (local.get $w) (i32.const -1) (local.get $h))'
  const rows = [
    // [name, body, whether the short word is right]
    ['two keys in one slot', `${key(X)} (local.set $r ${PICK}) ${key(Y)} (i32.add (local.get $r) (i32.mul ${PICK} (i32.const 3)))`, true],
    ['the slots held others before', `(local.set $w (i32.const 7)) (local.set $h (local.get $w)) (local.set $r (i32.add (local.get $w) (local.get $h))) ${key(X)} (i32.add (local.get $r) ${PICK})`, true],
    ['the slots hold others after', `${key(X)} (local.set $r ${PICK}) (local.set $w (i32.const 5)) (local.set $h (i32.const 1)) (i32.add (local.get $r) (i32.add (local.get $w) (local.get $h)))`, true],
    ['the word is read bare', `${key(X)} (local.set $r ${PICK}) (i32.add (local.get $r) (local.get $w))`, false],
    ['the word is read bare on one path', `${key(X)} (local.set $r ${PICK}) (if (local.get $c) (then (local.set $w (i32.const 5)))) (i32.add (local.get $r) (local.get $w))`, false],
    ['the answer is another\'s where the word is read', `${key(X)} (local.set $r ${PICK}) (local.set $h (i32.const 1)) (i32.add (local.get $r) ${PICK})`, false],
    ['the answer is another\'s on one path', `${key(X)} (if (local.get $c) (then (local.set $h (i32.const 1)))) ${PICK}`, false],
    ['a loop brings the word round to a bare read', `(loop $l (local.set $r (i32.add (local.get $r) (local.get $w))) ${key(X)} (local.set $r (i32.add (local.get $r) ${PICK})) (local.set $c (i32.sub (local.get $c) (i32.const 1))) (br_if $l (i32.gt_s (local.get $c) (i32.const 0)))) (local.get $r)`, false],
  ]
  for (const [name, body, short] of rows) {
    const text = `(module (func (export "f") (param $x f64) (param $y f64) (param $c i32) (result i32) (local $w i32) (local $h i32) (local $r i32) ${body}))`
    const run = async (ir) => (await WebAssembly.instantiate(compileWat(ir))).instance.exports.f
    const lowered = guardToInt32(parseWat(text), true), left = (JSON.stringify(lowered).match(/i64\.trunc_sat_f64_s/g) || []).length
    is(left === 0, short, `${name}: ${short ? 'the short word' : 'the exact truncation'}`)
    const got = await run(lowered), exact = await run(parseWat(text))
    for (const x of EDGES) for (const [y, c] of [[2, 0], [x / 2, 1], [0.5, 2]]) is(got(x, y, c), exact(x, y, c), `${name}: ${x}, ${y}, ${c}`)
  }
})
