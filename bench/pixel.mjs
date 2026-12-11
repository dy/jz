// A float colour packed to a pixel, three conversions to a word a pixel (examples/maze's render):
// what each way of running it costs on this machine. The source below runs as JS and as jz's
// wasm; beside them the same loop by hand, its conversions jz's own scalar form, and two pixels
// a pass in lanes under a test of their range. Every form answers alike, on colours inside a
// byte (timed) and on ones past a word, infinite and NaN (checked).
//
//   node bench/pixel.mjs
import { compile as watr } from 'watr'
import jz from '../index.js'

const SRC = `let W = 0, H = 0
let colMap, rowMap, shade, heat, px
let th = new Float64Array(6)
export let init = (wild) => {
  W = 256; H = 256
  colMap = new Int32Array(256); rowMap = new Int32Array(256)
  shade = new Int32Array(8192); heat = new Float32Array(8192); px = new Uint32Array(65536)
  for (let x = 0; x < 256; x++) { colMap[x] = x >> 1; rowMap[x] = x >> 2 }
  let s = 12345
  for (let i = 0; i < 8192; i++) { s = (s * 1103515245 + 12345) | 0; shade[i] = (s >>> 8) & 255; heat[i] = ((s >>> 16) & 255) / 200 }
  th[0] = 10; th[1] = 20; th[2] = 30; th[3] = 235; th[4] = 215; th[5] = 195
  if (wild === 1) { th[3] = 1e12; th[4] = -3e9; th[5] = 2147483900; heat[5] = Infinity; heat[77] = NaN; heat[130] = -Infinity }
}
export let frame = () => {
  let y = 0
  while (y < H) {
    let brow = rowMap[y] * 128
    let x = 0
    while (x < W) {
      let c = brow + colMap[x]
      let v = shade[c] / 255.0 + heat[c]
      if (v > 1.0) v = 1.0
      let r = (th[0] + (th[3] - th[0]) * v) | 0
      let g = (th[1] + (th[4] - th[1]) * v) | 0
      let b = (th[2] + (th[5] - th[2]) * v) | 0
      px[y * W + x] = (255 << 24) | (b << 16) | (g << 8) | r
      x++
    }
    y++
  }
}
export let sum = () => { let h = 0; for (let i = 0; i < 65536; i++) h = (Math.imul(h, 31) + px[i]) | 0; return h }
export let views = () => [colMap, rowMap, shade, heat, th, px]`

// ---- the loop by hand: colMap 0x1000, rowMap 0x1400, th 0x1800, shade 0x2000, heat 0xA000, px 0x20000
const MAGIC = '(f64.const 6755399441055744)', INF = '(f64.const inf)'
const exact = x => `(select (i32.wrap_i64 (i64.trunc_sat_f64_s ${x})) (i32.const 0) (f64.ne ${x} ${INF}))`
// jz's scalar form of a number made for its conversion (optimize/to-int32.js inNear)
const word = k => `(if (result i32) (i64.eq (i64.shr_u (local.tee $b (i64.reinterpret_f64 (f64.add (local.tee $q (f64.trunc (f64.add (local.get $t${k}) (f64.mul (local.get $d${k}) (local.get $v))))) ${MAGIC}))) (i64.const 52)) (i64.const 0x433))
        (then (i32.wrap_i64 (local.get $b))) (else ${exact('(local.get $q)')}))`
const hoist = [0, 1, 2].map(k => `(local.set $t${k} (f64.load (i32.const ${0x1800 + 8 * k}))) (local.set $d${k} (f64.sub (f64.load (i32.const ${0x1800 + 8 * (k + 3)})) (local.get $t${k})))`).join('\n    ')
const cell = at => `(i32.shl (i32.add (local.get $brow) (i32.load (i32.add (i32.const ${0x1000 + at}) (i32.shl (local.get $x) (i32.const 2))))) (i32.const 2))`
const rows = (locals, pre, body, step) => `(local $y i32) (local $x i32) (local $brow i32) (local $row i32) ${locals}
    ${pre}
    (loop $Y
      (local.set $brow (i32.shl (i32.load (i32.add (i32.const 0x1400) (i32.shl (local.get $y) (i32.const 2)))) (i32.const 7)))
      (local.set $row (i32.add (i32.const 0x20000) (i32.shl (local.get $y) (i32.const 10))))
      (local.set $x (i32.const 0))
      (loop $X
        ${body}
        (br_if $X (i32.lt_s (local.tee $x (i32.add (local.get $x) (i32.const ${step}))) (i32.const 256))))
      (br_if $Y (i32.lt_s (local.tee $y (i32.add (local.get $y) (i32.const 1))) (i32.const 256))))`
const at = '(i32.add (local.get $row) (i32.shl (local.get $x) (i32.const 2)))'
const scalar = rows('(local $c i32) (local $v f64) (local $q f64) (local $b i64) (local $t0 f64) (local $t1 f64) (local $t2 f64) (local $d0 f64) (local $d1 f64) (local $d2 f64)', hoist, `
        (local.set $c ${cell(0)})
        (local.set $v (f64.add (f64.div (f64.convert_i32_s (i32.load (i32.add (i32.const 0x2000) (local.get $c)))) (f64.const 255)) (f64.promote_f32 (f32.load (i32.add (i32.const 0xA000) (local.get $c))))))
        (if (f64.gt (local.get $v) (f64.const 1)) (then (local.set $v (f64.const 1))))
        (local.set $r ${word(0)}) (local.set $g ${word(1)})
        (i32.store ${at} (i32.or (i32.or (i32.or (i32.const -16777216) (i32.shl ${word(2)} (i32.const 16))) (i32.shl (local.get $g) (i32.const 8))) (local.get $r)))`, 1)
  .replace('(local $c i32)', '(local $c i32) (local $r i32) (local $g i32)')

// two pixels a pass: the cells read one by one into lanes, the colours and their words in lanes
const LIM = '(v128.const f64x2 2147483648 2147483648)'
const lane = (k, r) => exact(`(f64x2.extract_lane ${k} (local.get ${r}))`)
const each = r => `(i32x4.replace_lane 1 (i32x4.splat ${lane(0, r)}) ${lane(1, r)})`
const past = r => `(f64x2.ge (f64x2.abs (local.get ${r})) ${LIM})`
const within = r => `(i32x4.all_true (f64x2.lt (f64x2.abs (local.get ${r})) ${LIM}))`
const TRUNC = { sat: 'i32x4.trunc_sat_f64x2_s_zero', relaxed: 'i32x4.relaxed_trunc_f64x2_s_zero' }
const colour = k => `(f64x2.add (local.get $T${k}) (f64x2.mul (local.get $D${k}) (local.get $vv)))`
const splats = [0, 1, 2].map(k => `(local.set $T${k} (f64x2.splat (f64.load (i32.const ${0x1800 + 8 * k})))) (local.set $D${k} (f64x2.sub (f64x2.splat (f64.load (i32.const ${0x1800 + 8 * (k + 3)}))) (local.get $T${k})))`).join('\n    ')
const pack = (r, g, b) => `(i64.store ${at} (i64x2.extract_lane 0 (v128.or (v128.or (v128.or (v128.const i32x4 -16777216 -16777216 -16777216 -16777216) (i32x4.shl ${b} (i32.const 16))) (i32x4.shl ${g} (i32.const 8))) ${r})))`
const gathered = `
        (local.set $c0 ${cell(0)}) (local.set $c1 ${cell(4)})
        (local.set $vv (f64x2.pmin (f64x2.add
          (f64x2.div (f64x2.convert_low_i32x4_s (i32x4.replace_lane 1 (v128.load32_zero (i32.add (i32.const 0x2000) (local.get $c0))) (i32.load (i32.add (i32.const 0x2000) (local.get $c1))))) (v128.const f64x2 255 255))
          (f64x2.promote_low_f32x4 (f32x4.replace_lane 1 (v128.load32_zero (i32.add (i32.const 0xA000) (local.get $c0))) (f32.load (i32.add (i32.const 0xA000) (local.get $c1))))))
          (v128.const f64x2 1 1)))
        (local.set $R ${colour(0)}) (local.set $G ${colour(1)}) (local.set $B ${colour(2)})`
const LANES = '(local $c0 i32) (local $c1 i32) (local $vv v128) (local $R v128) (local $G v128) (local $B v128) (local $T0 v128) (local $T1 v128) (local $T2 v128) (local $D0 v128) (local $D1 v128) (local $D2 v128)'
// a test a colour: past the word (or infinite) a lane, the exact form lane by lane (NaN truncates to zero in a lane as it does there)
const perColour = (trunc) => rows(LANES, splats, `${gathered}
        ${pack(...['$R', '$G', '$B'].map(r => trunc === 'sat'
          ? `(if (result v128) (v128.any_true ${past(r)}) (then ${each(r)}) (else (${TRUNC.sat} (local.get ${r}))))`
          : `(if (result v128) ${within(r)} (then (${TRUNC.relaxed} (local.get ${r}))) (else ${each(r)}))`))}`, 2)
// one test a pair of pixels
const perPair = rows(LANES, splats, `${gathered}
        (if (v128.any_true (v128.or (v128.or ${past('$R')} ${past('$G')}) ${past('$B')}))
          (then ${pack(each('$R'), each('$G'), each('$B'))})
          (else ${pack(...['$R', '$G', '$B'].map(r => `(${TRUNC.sat} (local.get ${r}))`))}))`, 2)

const hand = (body) => new WebAssembly.Instance(new WebAssembly.Module(watr(`(module (memory (export "m") 8) (func (export "frame") ${body}))`))).exports
const js = new Function(SRC.replace(/export /g, '') + '\nreturn { init, frame, sum, views }')()
const FORMS = {
  'JS': () => js,
  'jz': () => jz(SRC, { optimize: 'speed' }).exports,
  'by hand, jz\'s scalar form': () => hand(scalar),
  'lanes, a test a colour': () => hand(perColour('sat')),
  'lanes, a test a pair of pixels': () => hand(perPair),
  'lanes, a test a colour, relaxed truncation': () => hand(perColour('relaxed')),
}
// a hand-written module reads what the JS run filled, and its pixels are hashed as JS's are
const BASES = [0x1000, 0x1400, 0x2000, 0xA000, 0x1800, 0x20000]
const bind = (e) => {
  if (e.init) return e
  const buf = e.m.buffer
  return { frame: e.frame,
    init: (wild) => { js.init(wild); js.views().forEach((a, i) => { if (i < 5) new a.constructor(buf, BASES[i], a.length).set(a) }) },
    sum: () => { const px = new Uint32Array(buf, 0x20000, 65536); let h = 0; for (let i = 0; i < 65536; i++) h = (Math.imul(h, 31) + px[i]) | 0; return h } }
}
const REPS = 400
let bad = false
const want = [0, 1].map(wild => { js.init(wild); js.frame(); return js.sum() })
console.log(`${''.padEnd(46)} ns a pixel   of JS`)
let base = 0
for (const [name, make] of Object.entries(FORMS)) {
  let e
  try { e = bind(make()) } catch (err) { console.log(`${name.padEnd(46)} ${String(err.message).slice(0, 60)}`); continue }
  const got = [0, 1].map(wild => { e.init(wild); e.frame(); return e.sum() })
  if (got[0] !== want[0] || got[1] !== want[1]) { console.log(`${name.padEnd(46)} ✗ answers ${got} for ${want}`); bad = true; continue }
  e.init(0)
  for (let i = 0; i < REPS; i++) e.frame()
  const t = []
  for (let r = 0; r < 9; r++) { const a = performance.now(); for (let i = 0; i < REPS; i++) e.frame(); t.push(performance.now() - a) }
  const ns = t.sort((a, b) => a - b)[4] * 1e6 / (REPS * 65536)
  base ||= ns
  console.log(`${name.padEnd(46)} ${ns.toFixed(3).padStart(10)}   ${(ns / base).toFixed(2)}`)
}
if (bad) process.exit(1)
