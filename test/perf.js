import test from 'tst'
import { ok, is } from 'tst/assert.js'
import { belowOpt, levels, onWasi, onKernel, ownedLevels } from './_matrix.js'
import { HELPER_SITE_PREFIX } from '../src/helper-counters.js'
import parseWat from 'watr/parse'
import printWat from 'watr/print'
import { parse as watTree, callsOutside, walk as walkWat } from '../scripts/wat-probe.mjs'
import { foldWords, oracle, funcWat, jz, compile } from './util.js'

// Helper: time N iterations, return ms
function bench(fn, n) {
  // Warmup
  for (let i = 0; i < Math.min(n, 100); i++) fn()
  const t = performance.now()
  for (let i = 0; i < n; i++) fn()
  return performance.now() - t
}

// Wall-clock speed pin. In `npm test` it is INFORMATIONAL ONLY — each test's
// console.log already prints the JS/WASM ratio, but the hard assertion is gated
// behind JZ_PERF=1. Shared CI runners are too noisy for a ±20% timing gate (it
// flakes), and the real competitive regression gate lives in `npm run bench` /
// `npm run test:bench` (bench/bench.mjs vs V8, AssemblyScript, Porffor, clang —
// every kernel below has a matching bench/<case>). Run `JZ_PERF=1 node
// test/perf.js` to hard-assert these pins locally.
const PERF_GATE = process.env.JZ_PERF === '1'
const pinFaster = (wasmTime, jsTime, factor = 1.2) => {
  if (PERF_GATE) ok(wasmTime < jsTime * factor, `WASM ${wasmTime.toFixed(1)}ms should be < JS ${jsTime.toFixed(1)}ms * ${factor}`)
}
// Median of n single-run samples — robust to GC pauses and scheduler jitter where a
// total-time bench at small n swings between runs.
const median = (fn, n) => {
  const xs = new Array(n)
  for (let i = 0; i < n; i++) { const t = performance.now(); fn(); xs[i] = performance.now() - t }
  xs.sort((a, b) => a - b)
  return xs[n >> 1]
}

// Entry guards may precede loop versioning. Select the first arm containing
// a loop, rather than assuming the first `then` is the optimized body.
function firstLoopArm(fn) {
  for (let t = fn.indexOf('(then'); t >= 0;) {
    let d = 0, i = t
    for (; i < fn.length; i++) { if (fn[i] === '(') d++; else if (fn[i] === ')' && --d === 0) break }
    const arm = fn.slice(t, i + 1)
    if (arm.includes('(loop')) return arm
    t = fn.indexOf('(then', i + 1)
  }
  return fn
}
// Time jsFn against wasmFn and pin the ratio. Under the gate only: without JZ_PERF=1
// nothing is timed, so the correctness checks above each pin are all the suite runs.
const pin = (label, jsFn, wasmFn, n, factor = 1.2, sample = bench, warm = 0) => {
  if (!PERF_GATE) return
  for (let i = 0; i < warm; i++) { jsFn(); wasmFn() }
  const jsTime = sample(jsFn, n), wasmTime = sample(wasmFn, n)
  console.log(`  ${label} x${n}: JS ${jsTime.toFixed(2)}ms, WASM ${wasmTime.toFixed(2)}ms, ratio ${(jsTime / wasmTime).toFixed(2)}x`)
  pinFaster(wasmTime, jsTime, factor)
}

function functionNames(wasm) {
  const [section] = WebAssembly.Module.customSections(new WebAssembly.Module(wasm), 'name')
  if (!section) return []
  const bytes = new Uint8Array(section)
  let i = 0
  const readUleb = () => {
    let n = 0, shift = 0
    while (true) {
      const b = bytes[i++]
      n |= (b & 0x7f) << shift
      if (!(b & 0x80)) return n >>> 0
      shift += 7
    }
  }
  const readName = () => {
    const len = readUleb()
    const s = new TextDecoder().decode(bytes.subarray(i, i + len))
    i += len
    return s
  }
  const names = []
  while (i < bytes.length) {
    const id = bytes[i++]
    const end = i + readUleb()
    if (id === 1) {
      const count = readUleb()
      for (let n = 0; n < count; n++) names.push([readUleb(), readName()])
    }
    i = end
  }
  return names
}

// Correctness + codegen quality tests

test('perf: fib(30) — WASM faster than JS', () => {
  const { exports: { fib } } = jz('export let fib = (n) => n <= 1 ? n : fib(n-1) + fib(n-2)')
  const jsFib = n => n <= 1 ? n : jsFib(n - 1) + jsFib(n - 2)

  is(fib(30), 832040)
  is(jsFib(30), 832040)

  pin(`fib(30)`, () => jsFib(30), () => fib(30), 5)
})
test('perf: mandelbrot escape grid — WASM faster than JS', () => {
  if (onWasi()) return  // wasi: run-reserved void entry
  // Bench-shape: render a 128x128 grid inside the wasm function.
  // The buggy let-in-loop pattern (`let x2 = zx*zx`) needs the widenPass fixpoint
  // re-walk to widen x2/y2 from i32 to f64 — without it the fractional value
  // gets `i32.trunc_sat_f64_s`'d and the checksum + perf both drift.
  const W = 128, H = 128, MAX = 96
  const src = `
    export let run = () => {
      let out = new Uint32Array(${W * H})
      let dx = ${(0.5 - -2.0) / W}
      let dy = ${(1.25 - -1.25) / H}
      for (let py = 0; py < ${H}; py++) {
        let cy = -1.25 + py * dy
        for (let px = 0; px < ${W}; px++) {
          let cx = -2.0 + px * dx
          let zx = 0, zy = 0, i = 0
          while (i < ${MAX}) {
            let x2 = zx * zx, y2 = zy * zy
            if (x2 + y2 > 4.0) break
            zy = 2 * zx * zy + cy
            zx = x2 - y2 + cx
            i++
          }
          out[py * ${W} + px] = i
        }
      }
      let h = 0x811c9dc5 | 0
      for (let i = 0; i < ${W * H}; i++) h = Math.imul(h ^ (out[i] | 0), 0x01000193) | 0
      return h >>> 0
    }
  `
  const { exports: { run } } = jz(src)
  const jsRun = () => {
    const out = new Uint32Array(W * H)
    const dx = (0.5 - -2.0) / W
    const dy = (1.25 - -1.25) / H
    for (let py = 0; py < H; py++) {
      const cy = -1.25 + py * dy
      for (let px = 0; px < W; px++) {
        const cx = -2.0 + px * dx
        let zx = 0, zy = 0, i = 0
        while (i < MAX) {
          const x2 = zx * zx, y2 = zy * zy
          if (x2 + y2 > 4.0) break
          zy = 2 * zx * zy + cy
          zx = x2 - y2 + cx
          i++
        }
        out[py * W + px] = i
      }
    }
    let h = 0x811c9dc5 | 0
    for (let i = 0; i < W * H; i++) h = Math.imul(h ^ (out[i] | 0), 0x01000193) | 0
    return h >>> 0
  }
  is(run(), jsRun())

  pin(`mandelbrot (${W}x${H}, max=${MAX})`, jsRun, run, 5)
})
test('perf: typed array sum — WASM competitive', () => {
  const { exports: { sum }, memory } = jz(`
    export let sum = (arr) => {
      let buf = new Float64Array(arr)
      let s = 0
      for (let i = 0; i < buf.length; i++) s += buf[i]
      return s
    }
  `)
  const N = 10000
  const data = new Float64Array(N)
  for (let i = 0; i < N; i++) data[i] = i * 0.1
  const wasmArr = memory.Float64Array(data)

  const jsSum = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s }
  const expected = jsSum(data)
  const got = sum(wasmArr)
  ok(Math.abs(got - expected) < 1e-6, `sum: ${got} ~ ${expected}`)

  pin(`typed sum (${N})`, () => jsSum(data), () => sum(wasmArr), 500)
})
// Bench-case pins
// Each test mirrors a bench/<case> kernel. Allocations + work happen inside
// the wasm function so jz fully narrows types (matching how `bench/<case>` is
// compiled with `main()` as the export). Pin: WASM < JS * 1.2.

test('perf: biquad cascade — WASM faster than JS', () => {
  const N = 24000, S = 8
  const cascadeSrc = (varKw) => `
    let v = x[i]
    for (${varKw} s = 0; s < ${S}; s++) {
      ${varKw} c = s * 5, sb = s * 4
      ${varKw} b0 = coeffs[c], b1 = coeffs[c+1], b2 = coeffs[c+2]
      ${varKw} a1 = coeffs[c+3], a2 = coeffs[c+4]
      ${varKw} x1 = state[sb], x2 = state[sb+1]
      ${varKw} y1 = state[sb+2], y2 = state[sb+3]
      ${varKw} y = b0*v + b1*x1 + b2*x2 - a1*y1 - a2*y2
      state[sb] = v
      state[sb+1] = x1
      state[sb+2] = y
      state[sb+3] = y1
      v = y
    }
    out[i] = v`
  const { exports: { run } } = jz(`
    export let run = () => {
      let x = new Float64Array(${N})
      let coeffs = new Float64Array(${S * 5})
      let state = new Float64Array(${S * 4})
      let out = new Float64Array(${N})
      for (let i = 0; i < ${N}; i++) x[i] = (i % 100) * 0.01 - 0.5
      for (let s = 0; s < ${S}; s++) {
        coeffs[s*5+0] = 0.10 + s * 0.001
        coeffs[s*5+1] = 0.20 - s * 0.0005
        coeffs[s*5+2] = 0.10
        coeffs[s*5+3] = -1.50 + s * 0.01
        coeffs[s*5+4] = 0.60 - s * 0.005
      }
      for (let i = 0; i < ${N}; i++) {${cascadeSrc('let')}
      }
      return out[${N - 1}]
    }
  `)
  const jsRun = () => {
    const x = new Float64Array(N), coeffs = new Float64Array(S * 5), state = new Float64Array(S * 4), out = new Float64Array(N)
    for (let i = 0; i < N; i++) x[i] = (i % 100) * 0.01 - 0.5
    for (let s = 0; s < S; s++) {
      coeffs[s*5+0] = 0.10 + s * 0.001
      coeffs[s*5+1] = 0.20 - s * 0.0005
      coeffs[s*5+2] = 0.10
      coeffs[s*5+3] = -1.50 + s * 0.01
      coeffs[s*5+4] = 0.60 - s * 0.005
    }
    for (let i = 0; i < N; i++) {
      let v = x[i]
      for (let s = 0; s < S; s++) {
        const c = s * 5, sb = s * 4
        const b0 = coeffs[c], b1 = coeffs[c+1], b2 = coeffs[c+2]
        const a1 = coeffs[c+3], a2 = coeffs[c+4]
        const x1 = state[sb], x2 = state[sb+1]
        const y1 = state[sb+2], y2 = state[sb+3]
        const y = b0*v + b1*x1 + b2*x2 - a1*y1 - a2*y2
        state[sb] = v
        state[sb+1] = x1
        state[sb+2] = y
        state[sb+3] = y1
        v = y
      }
      out[i] = v
    }
    return out[N - 1]
  }

  pin(`biquad (${N}x${S})`, jsRun, run, 15)
})
test('perf: mat4 multiply — WASM faster than JS', () => {
  const ITERS_INNER = 20000
  const { exports: { run } } = jz(`
    export let run = () => {
      let a = new Float64Array(16), b = new Float64Array(16), out = new Float64Array(16)
      for (let i = 0; i < 16; i++) { a[i] = (i+1) * 0.125; b[i] = (16-i) * 0.0625 }
      for (let n = 0; n < ${ITERS_INNER}; n++) {
        for (let r = 0; r < 4; r++) {
          for (let c = 0; c < 4; c++) {
            let s = 0
            for (let k = 0; k < 4; k++) s += a[r*4+k] * b[k*4+c]
            out[r*4+c] = s + n * 0.0000001
          }
        }
        let t = a[0]
        a[0] = out[15]
        a[5] = t + out[10] * 0.000001
      }
      return out[15]
    }
  `)
  const jsRun = () => {
    const a = new Float64Array(16), b = new Float64Array(16), out = new Float64Array(16)
    for (let i = 0; i < 16; i++) { a[i] = (i+1) * 0.125; b[i] = (16-i) * 0.0625 }
    for (let n = 0; n < ITERS_INNER; n++) {
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          let s = 0
          for (let k = 0; k < 4; k++) s += a[r*4+k] * b[k*4+c]
          out[r*4+c] = s + n * 0.0000001
        }
      }
      const t = a[0]
      a[0] = out[15]
      a[5] = t + out[10] * 0.000001
    }
    return out[15]
  }

  pin(`mat4 x${ITERS_INNER}`, jsRun, run, 10)
})
test('perf: poly bimorphic sum — WASM faster than JS', () => {
  if (onWasi()) return  // wasi: run-reserved void entry
  const N = 8192, ROUNDS = 80
  const { exports: { run } } = jz(`
    export let run = () => {
      let f64 = new Float64Array(${N}), i32 = new Int32Array(${N})
      for (let i = 0; i < ${N}; i++) { f64[i] = (i % 251) * 0.25; i32[i] = (i * 17) & 1023 }
      let h = 0x811c9dc5 | 0
      for (let r = 0; r < ${ROUNDS}; r++) {
        let sf = 0
        for (let i = 0; i < ${N}; i++) sf += f64[i]
        let si = 0
        for (let i = 0; i < ${N}; i++) si += i32[i]
        h = Math.imul(h ^ (sf | 0), 0x01000193) | 0
        h = Math.imul(h ^ (si | 0), 0x01000193) | 0
      }
      return h >>> 0
    }
  `)
  const jsRun = () => {
    const f64 = new Float64Array(N), i32 = new Int32Array(N)
    for (let i = 0; i < N; i++) { f64[i] = (i % 251) * 0.25; i32[i] = (i * 17) & 1023 }
    let h = 0x811c9dc5 | 0
    for (let r = 0; r < ROUNDS; r++) {
      let sf = 0
      for (let i = 0; i < N; i++) sf += f64[i]
      let si = 0
      for (let i = 0; i < N; i++) si += i32[i]
      h = Math.imul(h ^ (sf | 0), 0x01000193) | 0
      h = Math.imul(h ^ (si | 0), 0x01000193) | 0
    }
    return h >>> 0
  }
  is(run(), jsRun())

  pin(`poly (${N}x${ROUNDS})`, jsRun, run, 5)
})
test('perf: bitwise i32 chain — WASM faster than JS', () => {
  if (onWasi()) return  // wasi: run-reserved void entry
  const N = 16384, ROUNDS = 64
  const { exports: { run } } = jz(`
    export let run = () => {
      let state = new Int32Array(${N})
      let s = 0x1234abcd | 0
      for (let i = 0; i < ${N}; i++) {
        s ^= s << 13
        s ^= s >>> 17
        s ^= s << 5
        state[i] = s
      }
      for (let r = 0; r < ${ROUNDS}; r++) {
        for (let i = 0; i < ${N}; i++) {
          let x = state[i] | 0
          x ^= x << 7
          x ^= x >>> 9
          x = Math.imul(x, 1103515245) + 12345
          state[i] = x ^ (x >>> 16)
        }
      }
      return state[${N - 1}] >>> 0
    }
  `)
  const jsRun = () => {
    const state = new Int32Array(N)
    let s = 0x1234abcd | 0
    for (let i = 0; i < N; i++) {
      s ^= s << 13
      s ^= s >>> 17
      s ^= s << 5
      state[i] = s
    }
    for (let r = 0; r < ROUNDS; r++) {
      for (let i = 0; i < N; i++) {
        let x = state[i] | 0
        x ^= x << 7
        x ^= x >>> 9
        x = Math.imul(x, 1103515245) + 12345
        state[i] = x ^ (x >>> 16)
      }
    }
    return state[N - 1] >>> 0
  }
  is(run(), jsRun())

  pin(`bitwise (${N}x${ROUNDS})`, jsRun, run, 3)
})
test('perf: tokenizer scan — WASM faster than JS', () => {
  if (onWasi()) return  // wasi: run-reserved void entry
  const REPEAT = 256
  const { exports: { run } } = jz(`
    let BASE = 'let alpha_12 = beta + 12345; if (alpha_12 >= 99) { total = total + alpha_12; }\\n'
    export let run = () => {
      let s = ''
      for (let i = 0; i < ${REPEAT}; i++) s = s + BASE
      let h = 0x811c9dc5 | 0
      let number = 0, inNumber = 0, inIdent = 0, tokens = 0
      for (let i = 0; i < s.length; i++) {
        let c = s.charCodeAt(i)
        if (c >= 48 && c <= 57) {
          number = ((number * 10) + (c - 48)) | 0
          inNumber = 1
        } else {
          if (inNumber) { h = Math.imul(h ^ (number | 0), 0x01000193) | 0; tokens++; number = 0; inNumber = 0 }
          if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95) {
            if (!inIdent) { h = Math.imul(h ^ (c | 0), 0x01000193) | 0; tokens++ }
            inIdent = 1
          } else {
            if (c > 32) { h = Math.imul(h ^ (c | 0), 0x01000193) | 0; tokens++ }
            inIdent = 0
          }
        }
      }
      if (inNumber) { h = Math.imul(h ^ (number | 0), 0x01000193) | 0; tokens++ }
      h = Math.imul(h ^ (tokens | 0), 0x01000193) | 0
      return h >>> 0
    }
  `)
  const BASE = 'let alpha_12 = beta + 12345; if (alpha_12 >= 99) { total = total + alpha_12; }\n'
  const jsRun = () => {
    let s = ''
    for (let i = 0; i < REPEAT; i++) s = s + BASE
    let h = 0x811c9dc5 | 0
    let number = 0, inNumber = 0, inIdent = 0, tokens = 0
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i)
      if (c >= 48 && c <= 57) {
        number = ((number * 10) + (c - 48)) | 0
        inNumber = 1
      } else {
        if (inNumber) { h = Math.imul(h ^ (number | 0), 0x01000193) | 0; tokens++; number = 0; inNumber = 0 }
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95) {
          if (!inIdent) { h = Math.imul(h ^ (c | 0), 0x01000193) | 0; tokens++ }
          inIdent = 1
        } else {
          if (c > 32) { h = Math.imul(h ^ (c | 0), 0x01000193) | 0; tokens++ }
          inIdent = 0
        }
      }
    }
    if (inNumber) { h = Math.imul(h ^ (number | 0), 0x01000193) | 0; tokens++ }
    h = Math.imul(h ^ (tokens | 0), 0x01000193) | 0
    return h >>> 0
  }
  is(run(), jsRun())

  pin(`tokenizer (x${REPEAT})`, jsRun, run, 15)
})
test('perf: callback Array.map — WASM faster than JS', () => {
  if (onWasi()) return  // wasi: run-reserved void entry
  const N = 2048, INNER = 64
  const { exports: { run } } = jz(`
    export let run = () => {
      let a = []
      for (let i = 0; i < ${N}; i++) a.push((i % 97) - 48)
      let h = 0x811c9dc5 | 0
      for (let i = 0; i < ${INNER}; i++) {
        let b = a.map(x => x * 2 + i)
        for (let j = 0; j < b.length; j += 64) h = Math.imul(h ^ (b[j] | 0), 0x01000193) | 0
      }
      return h >>> 0
    }
  `)
  const jsRun = () => {
    const a = []
    for (let i = 0; i < N; i++) a.push((i % 97) - 48)
    let h = 0x811c9dc5 | 0
    for (let i = 0; i < INNER; i++) {
      const b = a.map(x => x * 2 + i)
      for (let j = 0; j < b.length; j += 64) h = Math.imul(h ^ (b[j] | 0), 0x01000193) | 0
    }
    return h >>> 0
  }
  is(run(), jsRun())

  pin(`callback (${N}x${INNER})`, jsRun, run, 15)
})
test('perf: aos object rows — WASM faster than JS', () => {
  if (onWasi()) return  // wasi: run-reserved void entry
  const N = 16384, INNER = 64
  const { exports: { run } } = jz(`
    export let run = () => {
      let rows = []
      for (let i = 0; i < ${N}; i++) rows.push({ x: i * 0.5, y: i + 1, z: (i & 7) - 3 })
      let xs = new Float64Array(${N}), ys = new Float64Array(${N}), zs = new Float64Array(${N})
      for (let r = 0; r < ${INNER}; r++) {
        for (let i = 0; i < ${N}; i++) {
          let p = rows[i]
          xs[i] = p.x + p.y * 0.25 + r
          ys[i] = p.y - p.z * 0.5
          zs[i] = p.z + p.x * 0.125
        }
      }
      return xs[${N - 1}] + ys[${N - 1}] + zs[${N - 1}]
    }
  `)
  const jsRun = () => {
    const rows = []
    for (let i = 0; i < N; i++) rows.push({ x: i * 0.5, y: i + 1, z: (i & 7) - 3 })
    const xs = new Float64Array(N), ys = new Float64Array(N), zs = new Float64Array(N)
    for (let r = 0; r < INNER; r++) {
      for (let i = 0; i < N; i++) {
        const p = rows[i]
        xs[i] = p.x + p.y * 0.25 + r
        ys[i] = p.y - p.z * 0.5
        zs[i] = p.z + p.x * 0.125
      }
    }
    return xs[N - 1] + ys[N - 1] + zs[N - 1]
  }
  is(run(), jsRun())

  pin(`aos (${N}x${INNER})`, jsRun, run, 3)
})
// Codegen quality assertions

test('codegen: boolean propagation — no __is_truthy on comparisons', () => {
  const wat = compile('export let f = (a, b) => { while (a < b && b > 0) { a++; b-- } return a }', { wat: true })
  // Comparisons in && should not need __is_truthy
  const trustyCalls = (wat.match(/__is_truthy/g) || []).length
  ok(trustyCalls === 0, `expected 0 __is_truthy calls in boolean &&, got ${trustyCalls}`)
})

test('codegen: i++ void context — no subtract-and-drop', () => {
  const wat = compile('export let f = (n) => { let s = 0; for (let i = 0; i < n; i++) s += i; return s }', { wat: true })
  // Should not contain (i32.sub ... (i32.const 1)) pattern from postfix desugaring
  // Check there's no "i32.sub" followed shortly by "drop" for the loop counter
  const subDrops = wat.match(/i32\.sub[\s\S]{0,20}i32\.const 1[\s\S]{0,20}drop/g)
  ok(!subDrops, `expected no sub-1-drop pattern, got ${subDrops?.length || 0}`)
})

test('codegen: asF64 on int constants — no unnecessary convert', () => {
  const wat = compile('export let f = (x) => { let s = 0; s = x * 2; return s }', { wat: true })
  // `0` and `2` in f64 context should emit f64.const, not f64.convert_i32_s(i32.const N)
  // Count f64.convert_i32_s of i32.const (the specific bad pattern)
  const converts = (wat.match(/f64\.convert_i32_s[\s\S]{0,30}i32\.const/g) || []).length
  ok(converts === 0, `expected 0 const-int-to-f64 converts, got ${converts}`)
})

test('codegen: for-loop counter matches .length type — no converts in loop', () => {
  if (belowOpt(2)) return  // the counter's width comes from the interval fixpoints, a level-2 pass (optimize/config.js)
  const wat = compile('export let f = (arr) => { let buf = new Float64Array(arr); let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i]; return s }', { wat: true })
  // .length emits as f64, so i should be f64 to avoid per-iter convert
  const loopMatch = wat.match(/\(loop[^]*?\(br \$loop/s)
  if (loopMatch) {
    const converts = (loopMatch[0].match(/f64\.convert_i32/g) || []).length
    ok(converts === 0, `expected 0 i32->f64 converts inside loop, got ${converts}`)
  }
})

test('codegen: ping-pong typed-array ternary select reads via direct load', () => {
  // The classic double-buffer: two typed-array globals, and a hot function that
  // picks one per pass with a ternary (`flip ? a : b`) then indexes it.
  // Regression for lenia's ring convolution, 0.31× → 1.13× over V8 once the
  // per-tap call vanished.
  const src = `
    let a, b, flip = 0
    export let init = (n) => { a = new Float64Array(n); b = new Float64Array(n); a[0] = 1 }
    export let step = (n) => {
      let src = flip === 0 ? a : b
      let dst = flip === 0 ? b : a
      flip = 1 - flip
      let s = 0, i = 0
      while (i < n) { s = s + src[i]; dst[i] = src[i] * 2; i = i + 1 }
      return s
    }
  `
  // Pre-watr + init excluded: init's `new Float64Array(n)` on the exported
  // boundary param rightly carries the TYPED-source copy arm (a cold
  // __typed_idx loop); the pin guards the HOT step function only.
  is(callsOutside(watTree(src, { level: 2, watr: false }), ['$__typed_idx'], /^\$init$/), 0,
    'ternary-selected typed buffers must read via direct load, not $__typed_idx')
  const { exports } = jz(src)             // same source as plain JS — correctness floor
  exports.init(8)
  is(exports.step(8), 1, 'sum reads the seeded buffer through the ternary select')
})

test('codegen: numeric export parameters need no in-loop coercion', () => {
  // The numeric export contract converts parameters at the boundary. Their
  // uses need no ToNumber calls, including when another function links the
  // generic helper. This must not depend on the removed, unsafe parameter hoist.
  const src = `
    let buf
    export let setup = (n) => { buf = new Float64Array(n); let i = 0; while (i < n) { buf[i] = i * 0.5 - 3.0; i = i + 1 } return n }
    export let calc = (scale, k) => {
      let s = 0.0, i = 0, n = 32
      while (i < n) { s = s + buf[i] * scale * k; i = i + 1 }
      return s
    }
  `
  const wat = compile(src, { wat: true })
  // Isolate calc's body; the hot loop must hold no per-iter __to_num.
  const calcBody = funcWat(wat, 'calc')
  // (at the speed tier the 32 passes are strips written out: no loop is left)
  const hot = calcBody.match(/\(loop[\s\S]*?\(br /)?.[0] ?? calcBody
  ok(/f64\.mul|f64x2\.(mul|relaxed_madd)/.test(hot) && !/call \$__to_num/.test(hot), 'param coercion must not remain inside the loop')
  // Correctness: identical to the same source as plain JS, across edge values.
  const { exports } = jz(src)
  exports.setup(32)
  let buf; const setup = (n) => { buf = new Float64Array(n); let i = 0; while (i < n) { buf[i] = i * 0.5 - 3.0; i = i + 1 } return n }
  const calc = (scale, k) => { let s = 0.0, i = 0, n = 32; while (i < n) { s = s + buf[i] * scale * k; i = i + 1 } return s }
  setup(32)
  for (const [a, b] of [[1.5, 2.0], [0, 0], [-2.3, 3.3], [1e9, 1e-9]]) is(exports.calc(a, b), calc(a, b))
})

test('codegen: reassigned exported param is NOT coercion-hoisted', () => {
  // The hoist assumes the param is unchanged across the loop — a reassignment
  // breaks that, so the scan must reject it and leave per-use coercion intact.
  const src = `
    let buf
    export let setup = (n) => { buf = new Float64Array(n); buf[0] = 1.0; return n }
    export let f = (p) => { let acc = 0.0, i = 0; while (i < 10) { acc = acc + buf[0] * p; p = p * 0.5; i = i + 1 } return acc }
  `
  const { exports } = jz(src)
  exports.setup(8)
  let buf; const setup = (n) => { buf = new Float64Array(n); buf[0] = 1.0; return n }
  const f = (p) => { let acc = 0.0, i = 0; while (i < 10) { acc = acc + buf[0] * p; p = p * 0.5; i = i + 1 } return acc }
  setup(8)
  for (const p of [4, -1.5, 1e8]) is(exports.f(p), f(p))   // geometric decay must match exactly
})

test('codegen: no-arg scalar allocator rewinds heap on return', () => {
  // (an array a function keeps to itself takes static storage, compile/fixed-memory.js: the heap path is pinned)
  const src = `
    export let f = () => {
      let a = new Float64Array(4)
      let i = 0
      a[i] = 7
      return a[i] | 0
    }
  `
  const wat = compile(src, { wat: true, optimize: { watr: false, staticLocals: false } })
  const body = wat.match(/\(func \$f[\s\S]*?\n  \)/)?.[0] || ''
  ok(/heap_save/.test(body), 'expected heap save local')
  ok(/global\.set \$__heap/.test(body), 'expected heap restore before return')
  // Runs on the kernel leg too: the bytes leg graduated to the native optimize
  // default once the kernel-L2 ratchet hit zero (the SIMD-vectorizer divergences
  // this guard once dodged are fixed).
  const { instance } = jz(src, { optimize: { watr: false, staticLocals: false } })
  const before = instance.exports.__jz_alloc(0)
  for (let i = 0; i < 20; i++) is(instance.exports.f(), 7)
  const after = instance.exports.__jz_alloc(0)
  is(after, before, 'heap pointer should be unchanged across rewound scalar calls')
})

test('codegen: guarded integer counter keeps a full Number fallback', () => {
  const src = 'export let f = (n) => { let acc = 0|0; for (let i = 0; i < n; i++) acc = (acc + i) | 0; return acc|0 }'
  // The guarded copy rests on the interval fixpoints, a level-2 pass (optimize/config.js).
  if (!belowOpt(2)) {
    const wat = compile(src, { wat: true })
    let fast
    walkWat(parseWat(wat), n => { if (!fast && n[0] === 'loop') fast = n })
    // An arbitrary bound cannot authorize wrapped storage. The guarded copy
    // removes conversions from the hot loop; the original keeps Number semantics.
    ok(/\(local \$\S*i\S*int\d+ i32\)/.test(wat), 'the guarded counter has an integer local')
    ok(/i32\.(?:lt|ge)_s/.test(JSON.stringify(fast)), 'the fast loop compares integers')
    let conversions=0
    walkWat(fast,n=>{if(/^(?:f64\.add|[if]64\.trunc|i32\.trunc)/.test(n[0]))conversions++})
    is(conversions,0,'the fast loop adds and accumulates without float conversions')
    ok(/\(local \$\S*i f64\)/.test(wat), 'the original counter preserves full Number values')
  }
  const host = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = jz(src, {optimize}).exports.f
    for (const n of [0, -0, 3, 3.5, -4294967296, NaN, -Infinity, 3, 0]) is(f(n), host(n), `O${optimize}: bound ${n}`)
  }
})

test('codegen: guarded global-bound array indices stay integer in the fast arm', () => {
  if (belowOpt(2)) return  // integer facts come from the interval fixpoints, a level-2 pass (optimize/config.js)
  if (onWasi()) return  // wasi: run-reserved renames locals
  // Using a Number as an index proves no width. The stable global's guarded
  // snapshot establishes the fast counter's complete lifetime instead.
  const wat = compile(`
    let N = 0; let x;
    export let init = (k) => { N = k; x = new Float64Array(k); return x; };
    export let run = () => { let i = 0; while (i < N) { x[i] = x[i] * 2.0; i++; } };
  `, { wat: true })
  const run = wat.match(/\(func \$run[\s\S]*?\n  \)/)?.[0] || ''
  // (the counter's word may share a local with other words: its loop tests in i32)
  ok(/i32\.(lt|ge)_s/.test(firstLoopArm(run)) && !/f64\.(lt|le|gt|ge)/.test(firstLoopArm(run)), 'the guarded index counter stays i32')
  // (the bound's own rounding runs once at the arm's entry: the loops convert nothing)
  let inLoop = 0
  walkWat(parseWat(firstLoopArm(run)), (n, inside) => { if (inside && /trunc_sat_f64_s|trunc_f64_s/.test(n[0])) inLoop++ })
  is(inLoop, 0, 'no per-access trunc_sat in the integer arm')
  ok(run.includes('(local $i f64)'), 'the fallback retains the original counter')
})

test('codegen: nested-loop indices retain full Number growth', () => {
  if (onWasi()) return
  // An index use does not bound id*=4 or 2*(id-1). This original FFT-shaped
  // source needs its Number fallback; bounded FFT fast arms are pinned in simd.js.
  const wat = compile(`
    let N = 0; let x;
    export let init = (k) => { N = k; x = new Float64Array(k); return x; };
    export let run = () => {
      let ix = 0, id = 4;
      while (ix < N) {
        let i0 = ix;
        while (i0 < N) { x[i0] = x[i0] * 2.0; i0 += id; }
        ix = 2 * (id - 1);
        id *= 4;
      }
    };
  `, { wat: true })
  const run = funcWat(wat, 'run')
  for(const name of ['ix','i0','id'])ok(new RegExp(`\\(local \\$(__inl\\d+_)?${name} f64\\)`).test(run), `${name} retains its full Number domain`)
  ok(run.includes('f64.mul'), 'the geometric stride keeps Number multiplication')
})

// These bounded-work siblings expose the values that an unchecked int32
// carrier would wrap, without allocating a huge array or running billions of trips.
test('codegen: index recurrences preserve wide Number intermediates', () => {
  const src=`export function nested(n,id){let ix=0,i0=0,steps=0;const out=[];
    while(ix<n&&steps<3){i0=ix;let inner=0;
      while(i0<n&&inner<3){out.push(i0);i0+=id;inner++}
      ix=2*(id-1);id*=4;out.push(ix,id);steps++
    }return out}
    export function index(p,w,q){p=p|0;w=w|0;q=q|0;
      const a=new Float64Array([7,11]),idx=p*w+q;return[idx,a[idx],idx|0]}`
  const expected=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')) {
    const got=jz(src,{optimize}).exports
    for(const [n,id] of [[0,4],[32,4],[2147483649,2147483647],[4294967300,1073741824],
      [2**55,2**53],[4,0.5],[4,-0],[3,NaN],[Infinity,Infinity],[32,4],[0,4]])
      is(got.nested(n,id),expected.nested(n,id), `O${optimize}: nested ${n}/${id}`)
    for(const args of [[0,1,0],[0,1,1],[1,1,0],[2147483647,2147483647,0],
      [2147483647,2147483647,1],[-2147483648,2147483647,2147483647],[65536,65536,0],
      [0,1,1],[0,1,0]])
      is(got.index(...args),expected.index(...args), `O${optimize}: index ${args}`)
  }
})

test('codegen: float→int |0 of a finite, in-range value drops the +∞-guard select', () => {
  // `(expr)|0` (ToInt32) normally lowers to `select(i32.wrap(i64.trunc_sat_f64_s X), 0, X≠∞)` —
  // the select exists ONLY to remap +∞→0 (trunc_sat+wrap gives −1 there). When value-range
  // analysis PROVES X finite & within i32 (here a u8 load /255 scaled into [10,210]), the guard
  // is dead: the wrapped i64 truncation alone, which V8 runs faster than the bare
  // `i32.trunc_sat_f64_s` (src/optimize/to-int32.js).
  // Pervasive in colour-packing / coordinate truncation. (Range analysis is structural — it sees an
  // INLINED finite expression; a value CSE'd into an f64 local stays guarded, by design.) Pin both:
  // the guard is gone AND the result still equals JS ToInt32 across in-range, wrap-boundary, ±∞.
  // `set` owns the byte STORE (its own param→u8 coercion); `pack`/`wide` read the byte via a load,
  // so their function bodies contain ONLY the |0 truncation under test — no confounding coercion.
  // Root F: an arbitrary-index u8[i] is a branchless checked select-read by design —
  // a CONST length + masked index keeps the loads proven-bare so the fn body contains
  // ONLY the |0 truncation under test.
  // Root F: `u8[i&3]` is mask-PROVEN against the const length (bare load), but the
  // f64→i32 INDEX coercion of the param carries its own documented ∞-guard select +
  // i64 trunc — the |0-under-test is everything AFTER the load, so the pins scope
  // to the post-load slice.
  const src = `const n=4; let u8=new Uint8Array(n);
    export let set = (i,b) => { u8[i&3]=b }
    export let pack = (i) => (10.0+200.0*(u8[i&3]/255.0))|0
    export let wide = (i) => (u8[i&3]*10000000.0)|0
    export let vardiv = (a,c) => (a*1.0/c)|0`
  const wat = compile(src, { optimize: 'speed', wat: true })
  const beforeLoad = (fn) => fn.slice(0, fn.indexOf('i32.load8_u'))   // s-exprs print outermost-first
  const pack = beforeLoad(wat.match(/\(func \$pack[\s\S]*?\n  \)/)[0])
  // (the speed tier's word of a bounded value is the add: its 1.5·2^52 sum read as bits)
  ok(/i64\.reinterpret_f64\s*\(f64\.add\s*\(f64\.trunc/.test(pack) && !/\bselect\b/.test(pack) && !/trunc_sat_f64_s/.test(pack),
    'in-range |0 is the exact word by the add — no +∞-guard select, no truncation')
  const wide = beforeLoad(wat.match(/\(func \$wide[\s\S]*?\n  \)/)[0])
  ok(!/\bselect\b/.test(wide), 'finite-but-large |0 drops the +∞ guard (keeps the mod-2^32 wrap)')
  const { exports } = jz(src, { optimize: 'speed' })
  const u = (i, b) => { exports.set(i, b); return i }
  // First branch — proven in-range [10,210]: bare trunc, exact ToInt32.
  for (const b of [0, 1, 127, 200, 255]) is(exports.pack(u(0, b)), (10.0 + 200.0 * (b / 255.0)) | 0, `pack(${b}) ≡ JS |0`)
  // Second branch — proven finite but [0, 2.55e9] exceeds i32: 255·1e7 wraps negative; must match JS.
  for (const b of [0, 100, 215, 255]) is(exports.wide(u(1, b)), (b * 10000000.0) | 0, `wide(${b}) ≡ JS |0 (wrap)`)
  // Variable divisor ⇒ value may be ±∞ (a/0); range unknown ⇒ the guard MUST stay (∞→0, not −1).
  for (const [a, c] of [[10, 3], [100, 7], [5, 0]]) is(exports.vardiv(a, c), ((a * 1.0 / c) | 0), `vardiv(${a},${c}) ≡ JS |0 (guard kept: ${c === 0 ? '∞→0' : 'finite'})`)
})

test('codegen: unary negation feeding arithmetic drops its redundant NaN-canon', () => {
  // `-x` canon-izes (f64.neg flips a NaN's sign bit → non-canonical number-NaN).
  const wat = compile('export let f = (a, b) => a * (-b) + (-a) * b', { optimize: 'speed', wat: true })
  is((wat.match(/f64\.const nan/g) || []).length, 0, 'inline negation in arithmetic carries no NaN-canon')
  // Correctness across NaN/±0/finite: the value is identical with or without the canon here.
  const { exports } = jz('export let f = (a, b) => a * (-b) + (-a) * b', { optimize: 'speed' })
  for (const [a, b] of [[3, 4], [-2.5, 1.5], [0, 7]]) is(exports.f(a, b), a * (-b) + (-a) * b, `neg-arith f(${a},${b})`)
})

test('codegen: integer accumulation from a GLOBAL typed array reads native i32 (no f64 round-trip)', () => {
  if (belowOpt(2)) return  // integer facts come from the interval fixpoints, a level-2 pass (optimize/config.js)
  // `ax = ax + DX[dir]` with DX a module-global Int32Array and ax/dir i32: the read + add
  // must stay in the i32 domain (one i32.add), not round-trip i32.load → f64.convert →
  // f64.add → i32.trunc_sat. The global typed array's element type was invisible to
  // exprType during analyze/emit (only locals/params were consulted), so the whole
  // expression widened to f64 — the ulam spiral measured 2.2× SLOWER than V8; with the
  // global typed-elem registry consulted it is ~1.6× faster.
  const wat = compile(`
    let DX = new Int32Array([1, 0, -1, 0])
    let out = new Int32Array(1)
    export let walk = () => {
      let ax = 0, dir = 0, i = 0
      while (i < 1000) { ax = ax + DX[dir]; dir = (dir + 1) & 3; i = i + 1 }
      out[0] = ax
    }`, { wat: true })
  // Every `+` in the kernel is integer (ax, DX[dir], dir+1, i+1) so a correct lowering has NO
  // f64 arithmetic at all.
  is((wat.match(/f64\.add/g) || []).length, 0, 'no f64.add on the integer accumulation')
  is((wat.match(/f64\.convert_i32_s/g) || []).length, 0, 'no i32→f64 convert feeding the accumulation')
  ok((wat.match(/i32\.add/g) || []).length >= 1, 'accumulation lowers to native i32.add')
})

test('codegen: integer const-global folds to i32 — x % CONST_GLOBAL takes the integer path', () => {
  if (belowOpt(2)) return  // integer facts come from the interval fixpoints, a level-2 pass (optimize/config.js)
  // `const N = 16384` is an immutable integer constant. A counter bounded by it must stay i32,
  // and `x % N` must lower to native i32.rem_s — not fold N to an f64 constant and route `%`
  // through the software f64 remainder (the long-division the crc32/json outer loops paid).
  const wat = compile(`
    const N = 16384
    export let f = (iters) => {
      let acc = 0
      for (let it = 0; it < (iters | 0); it++) acc = (acc + (it % N)) | 0
      return acc | 0
    }`, { wat: true })
  // (unsigned where the counter is proven no less than zero, which by a power of two is its mask)
  ok(/i32\.rem_[su]/.test(wat) || /\(i32\.and\s*\(local\.get [^)]+\)\s*\(i32\.const 16383\)/.test(wat), 'x % CONST_GLOBAL lowers to the i32 remainder')
  is((wat.match(/f64\.copysign/g) || []).length, 0, 'no software f64-remainder for the integer modulo')
})

test('codegen: sound load-CSE — reuse arr[idx] across a disjoint-index store, never across a same-index one', () => {
  const loads = (src, opt) => (compile(src, { wat: true, ...opt }).match(/f64\.load/g) || []).length
  // fft butterfly shape over module-global typed arrays (so the reads are direct f64.load):
  // `RE[a]` is read twice across stores at `RE[b]`/`IM[b]` (b = a+half, half ≥ 1 inside `for(j<half)`),
  // so the indices are PROVABLY disjoint — the second `RE[a]` load is CSE-eliminated.
  const bf = `let RE=new Float64Array(2048), IM=new Float64Array(2048)
    export let f=(n)=>{ let half=n>>1; for(let len=2;len<=n;len<<=1){ for(let i=0;i<n;i+=len){
      for(let j=0;j<half;j++){ let a=i+j,b=a+half; let tr=RE[a]*0.5; let ti=IM[a]*0.5;
        RE[b]=RE[a]-tr; IM[b]=IM[a]-ti; RE[a]=RE[a]+tr; IM[a]=IM[a]+ti } } } }`
  ok(loads(bf, { optimize: 'speed' }) < loads(bf, { optimize: { level: 'speed', loadCSE: false } }),
    'butterfly RE[a] reload is CSE-eliminated (disjoint index b = a+half)')
  // UNSAFE: a store at the SAME index between the two reads must NOT be CSE'd (would miscompile).
  const same = `let A=new Float64Array(64)
    export let g=(n)=>{ let s=0.0; for(let i=0;i<n;i++){ let x=A[i]; A[i]=x*2.0+1.0; let y=A[i]; s+=x+y } return s }`
  is(loads(same, { optimize: 'speed' }), loads(same, { optimize: { level: 'speed', loadCSE: false } }),
    'same-index store between reads blocks CSE (no load eliminated)')
  // Semantics-preserving: identical result with the pass on vs off (also covers the run path).
  const onR = jz(same, { optimize: 'speed' }).exports.g(16)
  const offR = jz(same, { optimize: { level: 'speed', loadCSE: false } }).exports.g(16)
  is(onR, offR, 'load-CSE preserves the result')
})

test('codegen: load-CSE never reuses a load across a store through an aliasing view', () => {
  // Index inequality proves disjoint elements only on one element grid.
  const subarray = `let A = new Float64Array(8), B = A.subarray(1)
    export let f = () => { for (let i = 0; i < 8; i++) A[i] = i; let x = A[1]; B[0] = 100; let y = A[1]; return x + y }`
  const width = `let F = new Float64Array(4), U = new Uint8Array(F.buffer)
    export let f = () => { F[0] = 1.5; let x = F[0]; U[7] = 192; let y = F[0]; return x + y }`
  const widthJs = (() => { const F = new Float64Array(4), U = new Uint8Array(F.buffer); F[0] = 1.5; const x = F[0]; U[7] = 192; return x + F[0] })()
  for (const optimize of ownedLevels(2, 'speed')) {
    is(jz(subarray, { optimize }).exports.f(), 101, `subarray view store reloads (optimize ${optimize})`)
    is(jz(width, { optimize }).exports.f(), widthJs, `byte-view store reloads the f64 (optimize ${optimize})`)
  }
})

test('codegen: load-CSE reloads after user code — calls, and conversions that run toString/valueOf', () => {
  // A call runs after its arguments, so a load read in them does not survive it; a user
  // toString/valueOf runs inside `'' + p`, `p * 2` or `Math.abs(p)`, in this frame or a callee's.
  const cases = {
    'argument load before a writing call': [`let a = new Float64Array(4)
      let g = (v, d) => { a[0] = 5; return d > 0 ? g(v, d - 1) : v }
      export let f = () => { a[0] = 1; const t = g(a[0], 0); const z = a[0]; return t + z }`, 6],
    'toString in a concatenation': [`let a = new Float64Array(4)
      class P { toString() { a[0] = 5; return 'p' } }
      export let f = () => { a[0] = 1; let p = new P(); const x = a[0]; const s = '' + p; const z = a[0]; return x + z + s.length }`, 7],
    'valueOf in arithmetic': [`let a = new Float64Array(4)
      class P { valueOf() { a[0] = 5; return 1 } }
      export let f = () => { a[0] = 1; let p = new P(); const x = a[0]; const m = p * 2; const z = a[0]; return x + z + m }`, 8],
    'toString in a callee': [`let a = new Float64Array(4)
      class P { toString() { a[0] = 5; return 'p' } }
      let h = (k, d) => d > 0 ? h(k, d - 1) : String(new P()).length + k
      export let f = () => { a[0] = 1; const x = a[0]; const t = h(1, 0); const z = a[0]; return x + z + t }`, 8],
    'valueOf under Math.abs in a callee': [`let a = new Float64Array(4)
      class P { valueOf() { a[0] = 5; return -3 } }
      let h = (q, d) => d > 0 ? h(q, d - 1) : Math.abs(q)
      export let f = () => { a[0] = 1; const x = a[0]; const t = h(new P(), 0); const z = a[0]; return x + z + t }`, 9],
  }
  for (const [name, [src, expect]] of Object.entries(cases))
    for (const optimize of ownedLevels(2, 'speed')) is(jz(src, { optimize }).exports.f(), expect, `${name} (optimize ${optimize})`)
})

test('codegen: load-CSE preserves expression order and scoped index proofs', () => {
  const cases = [
    ['nested store', `let y=a[0]+(a[0]=2)+a[0];return y`, 5],
    ['index update', `let i=0;let y=a[i]+(i=1)+a[i];return y`, 4],
    ['call before first read', `let y=g(0)+a[0]+a[0];return y`, 10],
    ['short circuit', `let y=n&&a[0];a[0]=5;let z=a[0];return y+z`, 5],
    ['inclusive zero bound', `let s=0;for(let j=0;j<=n;j++){let i=j,b=i+n;let x=a[i];a[b]=7;let y=a[i];s+=x+y}return s`, 8],
    ['zero-trip guard does not dominate', `for(let j=0;j<n;j++)a[2]=j;let i=0,b=i+n;let x=a[i];a[b]=7;let y=a[i];return x+y`, 8],
    ['reassigned alias', `for(let j=0;j<2;j++){let i=0,b=i+1;b=i;let x=a[i];a[b]=7;let y=a[i];return x+y}`, 8],
    ['changed alias base', `let i=0,b=i+1;i=1;let x=a[i];a[b]=7;let y=a[i];return x+y`, 9],
    ['large numeric index stays out of bounds', `const bound=4294967296;for(let j=0;j<bound;j++){let i=0,b=i+bound;let x=a[i];a[b]=7;return x+a[i]}`, 2],
    ['word-index wrap', `const bound=4294967296;for(let j=0;j<bound;j++){let i=0,b=(i+bound)|0;let x=a[i];a[b]=7;return x+a[i]}`, 8],
    ['unbounded numeric displacement', `const bound=n+4294967296;for(let j=0;j<bound;j++){let i=0,b=i+bound;let x=a[i];a[b]=7;return x+a[i]}`, 2],
    ['unbounded word displacement', `const bound=n+4294967296;for(let j=0;j<bound;j++){let i=0,b=(i+bound)|0;let x=a[i];a[b]=7;return x+a[i]}`, 8],
  ]
  for (const [name, body, expected] of cases) for (const optimize of ownedLevels(2, 'speed')) {
    const src = `let a=new Float64Array([1,2,3]);function g(n){a[0]=5;return n>0?g(n-1):0}export function f(n){${body}}`
    is(jz(src, { optimize }).exports.f(0), expected, `${name}, ${optimize}`)
  }
})

test('codegen: shared integer gathers do not acquire an artificial undefined initializer', () => {
  const src = `const a=new Int32Array([1,2,3,0]),b=new Float64Array([5,7,11,13]);
    export function f(n){let s=0;for(let i=0;i<n;i++)s+=b[a[i]]+a[i]*a[i];return s}`
  for (const optimize of ownedLevels(2, 'speed')) {
    const f = jz(src, { optimize }).exports.f
    for (const n of [0, 1, 4, 5, 4, 0])
      is(f(n), n > 4 ? NaN : n === 0 ? 0 : n === 1 ? 8 : 50, `O${optimize}: ${n} reads`)
  }
  if (onKernel()) return
  const w = compile(src.replace('i<n', 'i<4'), { optimize: 'speed', wat: true })
  ok(!w.includes('i64.trunc_sat_f64_s'), 'present integer gather indices keep their i32 representation')
  ok(!w.includes('nan:0x7FF8000100000000'), 'numeric scratch introduces no null coercions')
})

test('codegen: a cached in-bounds element stores as the Number it holds', () => {
  // Load CSE caches `a[i]`/`a[c]` across the sift's compare and swap.
  const sift = (bound) => `const a = new Float64Array(8)
    export function f(x, n) {
      for (let k = 0; k < 8; k++) a[k] = k === 2 ? x : k
      let i = 0, c = 1
      while (c < ${bound}) {
        if (c + 1 < ${bound} && a[c] < a[c + 1]) c++
        if (a[i] >= a[c]) break
        const t = a[i]; a[i] = a[c]; a[c] = t
        i = c; c = 2 * i + 1
      }
      return [a[0], a[1], a[2], a[5], a[6], 1 / a[0]]
    }`
  for (const bound of ['8', 'n']) {
    const src = sift(bound), native = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 'speed', 'size')) {
      const f = jz(src, { optimize }).exports.f
      for (const x of [100, -0, NaN, -Infinity, Infinity, 3.5]) for (const n of [8, 12])
        is(f(x, n), native(x, n), `c < ${bound}, O${optimize}, x=${x}, n=${n}`)
    }
  }
  if (onKernel()) return
  const w = compile(sift('8'), { optimize: 'speed', wat: true })
  ok(!w.includes('0x7FF8000100000000'), 'proven cached elements store without a nullish fold')
})

test('codegen: a loop guard offset from its counter stays integer within its test range', () => {
  const loop = (head) => `const a = new Int32Array(64)
    export function f(x) { a[5] = x | 0; let s = 0, t = 0; for (${head}) { s = (s + a[i & 63]) | 0; t++ } return [s, t] }`
  const heads = [
    'let i = 0; i + 3 <= 48; i += 3',              // proven: the sum stays below 52
    'let i = 1; i + 1 < 40; i++',
    'let i = 30; i - 4 >= 0; i -= 4',              // decreasing: the test sees one step below the hull
    'let i = x | 0; i + 1 <= 5; i++',              // any start: a zero-trip start above the bound
    'let i = 2147483640; i + 3 <= 2147483647; i += 3', // the sum passes INT_MAX at the exit test
  ]
  for (const head of heads) {
    const src = loop(head), native = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 'speed', 'size')) {
      const f = jz(src, { optimize }).exports.f
      for (const x of [0, 7, -3, 2147483647, 100]) is(f(x), native(x), `${head}, O${optimize}, x=${x}`)
    }
  }
  if (onKernel()) return
  // (without the late ToInt32 lowering: the range test of `x | 0` compares in f64)
  const hot = compile(loop(heads[0]), { optimize: { level: 'speed', guardedToInt32: false }, wat: true })
  ok(!/f64\.(le|lt|add)/.test(hot), 'a bounded offset guard compares in i32')
  // (f64, or the i64 the integer pass carries the same sum in: no i32 that wraps)
  ok(/f64\.(le|lt)|i64\.(le|lt|gt|ge)_s/.test(compile(loop(heads[4]), { optimize: 'speed', wat: true })), 'a guard sum that can pass INT_MAX keeps f64')
})

test('codegen: an element read keyed by an integer element stays a word', () => {
  // base64 decode: `dec[src[i]]` keys one table by another array's byte. The
  // table is built through a nested key and reaches the loop as a parameter.
  const src = (bound) => `const buildDec = (enc, dec) => {
      for (let i = 0; i < 256; i++) dec[i] = 0
      for (let i = 0; i < 64; i++) dec[enc[i]] = i
    }
    const decode = (src, n, dec, out) => {
      let op = 0
      for (let i = 0; i + 4 <= n; i += 4) {
        const a = dec[src[i]], b = dec[src[i + 1]], c = dec[src[i + 2]], d = dec[src[i + 3]]
        out[op] = (a << 2) | (b >>> 4); out[op + 1] = ((b & 15) << 4) | (c >>> 2); out[op + 2] = ((c & 3) << 6) | d
        op += 3
      }
      return op
    }
    const run = (src, dec, out, n) => {
      let h = 0
      for (let it = 0; it < 3; it++) { decode(src, n, dec, out); h = (h + out[it]) | 0; src[it] = (src[it] + 1) & 255 }
      return h
    }
    export function f(x) {
      const src = new Uint8Array(12), dec = new Uint8Array(256), out = new Uint8Array(9), enc = new Uint8Array(64)
      for (let i = 0; i < 64; i++) enc[i] = (i * 5 + 3) & 255
      buildDec(enc, dec)
      src[x & 7] = x
      const h = run(src, dec, out, ${bound}) + run(src, dec, out, ${bound})
      return [out[0], out[1], out[2], out[5], out[8], h]
    }`
  for (const bound of ['12', 'x & 15']) {
    const s = src(bound), native = oracle(s).f
    for (const optimize of ownedLevels(0, 2, 'speed', 'size')) {
      const f = jz(s, { optimize }).exports.f
      for (const x of [3, 200, 0, 16, 255, 13]) is(f(x), native(x), `bound ${bound}, O${optimize}, x=${x}`)
    }
  }
  if (onKernel()) return
  const w = funcWat(compile(src('12'), { optimize: 'speed', wat: true }), 'run')
  ok(w && !/\(local \$\S+ f64\)/.test(w), 'present gathered bytes stay in i32 locals')
})

test('codegen: a loop-declared counter bounds the declarations its body types', () => {
  // bytebeat: an inlined helper's `t * (mask)` fits a word once `t` carries its
  // loop's test range and a computed non-negative mask bounds `&`
  const beat = (bound) => `const sample = (t) => {
      const v1 = (t * 5 & t >> 7) | (t * 3 & t >> 10)
      const v2 = t * (((t >> 12) | (t >> 8)) & (63 & (t >> 4)))
      return (v1 + v2) & 255
    }
    const render = (buf, n) => { for (let t = 0; t < n; t++) buf[t] = sample(t) }
    export function f(x) {
      const buf = new Uint8Array(4096)
      render(buf, ${bound}); render(buf, ${bound})
      let h = 0
      for (let i = 0; i < 4096; i++) h = (h * 31 + buf[i]) | 0
      return h + buf[x & 4095]
    }`
  for (const bound of ['4096', '(x & 4095) + 1']) {
    const src = beat(bound), native = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 'speed', 'size')) {
      const f = jz(src, { optimize }).exports.f
      for (const x of [0, 7, 4095, 1234]) is(f(x), native(x), `bound ${bound}, O${optimize}, x=${x}`)
    }
  }
  // the range stays sound: a start near INT_MAX, a closure write, a shared name,
  // a descending counter, and a negative operand under a bounded mask
  const edges = [
    'let s = 0; for (let t = 2147483640; t < 2147483647; t++) s = (s + t * ((t >> 20) & (x & 3))) | 0; return s',
    'let s = 0; let bump; for (let t = 0; t < 40; t++) { bump = () => { t += 3 }; if (t === x) bump(); s = (s + t * (t & (x & 63))) | 0 } return s',
    'let s = 0; for (let t = 0; t < 10; t++) s += t * (t & 7); for (let t = 0; t < 100000; t++) s += t * (t & (x & 63)); return s',
    'let s = 0; for (let t = 64; t >= 0; t -= 3) s = (s + t * ((t >> 1) & (x & 15))) | 0; return s',
    'let s = 0; for (let t = 0; t < 30; t++) s = (s + ((x - 100) & (t & 31)) * 65536) | 0; return s',
  ]
  for (const body of edges) {
    const src = `export function f(x) { ${body} }`, native = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 'speed', 'size'))
      for (const x of [0, 5, 63, -1]) is(jz(src, { optimize }).exports.f(x), native(x), `${body.slice(0, 48)}…, O${optimize}, x=${x}`)
  }
  if (onKernel()) return
  const w = funcWat(compile(beat('4096'), { optimize: 'speed', wat: true }), 'render')
  ok(w && /v128|i32x4/.test(w) && !w.includes('f64.mul'), 'the counter-bounded product vectorizes in words')
})

test('codegen: buffers swapped between passes keep their shared length', () => {
  // radix sort's ping-pong: `const t = a; a = b; b = t` over equal buffers
  const pingpong = (lenA, lenB, extra = '') => `const pass = (src, dst, k) => {
      let a = src, b = dst
      for (let p = 0; p < 3; p++) {
        for (let i = 0; i < 16; i++) b[i] = (a[i] * 3 + k + p) | 0
        ${extra}
        const t = a; a = b; b = t
      }
      return a
    }
    export function f(x) {
      const u = new Int32Array(${lenA}), v = new Int32Array(${lenB})
      for (let i = 0; i < ${lenA}; i++) u[i] = i ^ x
      pass(v, u, x)
      const r = pass(u, v, x)
      let h = 0
      for (let i = 0; i < 16; i++) h = (h * 31 + (r[i] | 0)) | 0
      return [h, u[3], v[5] | 0]
    }`
  const cases = [
    ['equal', pingpong(16, 16)],
    ['unequal', pingpong(16, 8)],                                       // reads past the short buffer stay checked
    ['closure write', pingpong(16, 16, 'const grow = () => { b = new Int32Array(4) }; if (k === 99) grow()')],
  ]
  for (const [name, src] of cases) {
    for (const optimize of ownedLevels(0, 2, 'speed', 'size')) {
      const f = jz(src, { optimize }).exports.f, native = oracle(src).f
      for (const x of [0, 5, 99, -7]) is(f(x), native(x), `${name}, O${optimize}, x=${x}`)
    }
  }
  const param = `const pass = (a, b) => { for (let p = 0; p < 2; p++) { for (let i = 0; i < 8; i++) b[i] = a[i] + 1; const t = a; a = b; b = t } return a }
    export function f(x) { const r = pass(new Float64Array(8).fill(x), new Float64Array(4)); return [r[0], r[5]] }`
  for (const optimize of ownedLevels(0, 2, 'speed')) for (const x of [1, -2]) is(jz(param, { optimize }).exports.f(x), oracle(param).f(x), `reassigned params, O${optimize}, x=${x}`)
  if (onKernel()) return
  const w = funcWat(compile(pingpong(16, 16), { optimize: 'speed', wat: true }), 'f')
  ok(w && !w.includes('i32.lt_u'), 'equal ping-pong buffers need no bounds checks')
  const u = funcWat(compile(pingpong(16, 8), { optimize: 'speed', wat: true }), 'f')
  ok(u && u.includes('i32.lt_u'), 'unequal buffers keep their checks')
})

test('codegen: a typed array built by from is a fresh typed array', () => {
  // watr's assembler returns `Uint8Array.from(bytes)`: its consumer reads numbers,
  // so the loop compiling and hashing it may rewind its arena every pass
  const src = `class Box { constructor(v) { this.v = v } valueOf() { return this.v } }
    const make = (n) => { const out = []; for (let i = 0; i < n; i++) out.push((i * 7) & 255); return Uint8Array.from(out) }
    const mix = (h, x) => Math.imul(h ^ x, 16777619)
    const sum = (buf) => { let h = 0; for (let i = 0; i < buf.length; i++) h = mix(h, buf[i]); return h >>> 0 }
    export let main = (x) => { let h = 0; for (let k = 0; k < 40; k++) h = (h + sum(make(k + x))) | 0; return h }
    export let mapped = (x) => { const b = Int16Array.from([1, 2, x], (v, i) => v * 1000 + i); return [b[0], b[2], b.length] }
    export let boxed = (x) => { const b = Float32Array.from([new Box(x), new Box(1.5)]); return [b[0], b[1]] }`
  const native = oracle(src)
  for (const optimize of ownedLevels(0, 2, 'speed', 'size')) {
    const m = jz(src, { optimize }).exports
    for (const x of [0, 3, -9]) {
      is(m.main(x), native.main(x), `main, O${optimize}, x=${x}`)
      is(m.mapped(x), native.mapped(x), `mapped, O${optimize}, x=${x}`)
      is(m.boxed(x), native.boxed(x), `boxed, O${optimize}, x=${x}`)
    }
  }
  if (onKernel()) return
  const declined = []
  compile(src, { optimize: 'speed', whyNotRewind: (name, why) => declined.push(`${name}: ${why}`) })
  ok(!declined.some(d => /^\$main:/.test(d)), 'the loop consuming a fresh from() rewinds: ' + declined.filter(d => /main|sum/.test(d)).join('; '))
})

test('codegen: mutable integer hulls include every writer and preserve missing values', () => {
  const cases = [
    ['bounded reads', 'let x=0;for(let i=0;i<(n&3);i++)x=a[i];return (+x)*(+x)'],
    ['checked misses', 'let x=0;for(let i=0;i<n;i++)x=a[i];return (+x)*(+x)'],
    ['uninitialized', 'let x;if(n)x=a[1];return (+x)*(+x)'],
    ['wide writer', 'let x=0;if(n)x=a[1];if(n>1)x=65536;return (+x)*(+x)'],
    ['fractional writer', 'let x=0;if(n)x=a[1];if(n>1)x=0.5;return (+x)*(+x)'],
    ['closure writer', 'let x=0;const set=()=>{x=65536};if(n)x=a[1];if(n>1)set();return (+x)*(+x)'],
    ['compound step', 'let x=0;if(n)x=a[1];x+=n*65536;return (+x)*(+x)'],
    ['assignment step', 'let x=0;for(let i=0;i<n;i++)x=x+65536;return (+x)*(+x)'],
    ['signed zero', 'let x=0;if(n)x=-a[1];const y=n>1?0:1;return 1/((+x)*(+y))'],
    ['null writer', 'let x=0;if(n)x=a[1];if(n>1)x=null;return [x,(+x)*(+x)]'],
    ['destructured writer', 'let x=0;if(n)x=a[1];if(n>1)[x]=[65536];return (+x)*(+x)'],
    ['iterator writer', 'let x=0;if(n)x=a[1];if(n>1)for(x of [65536]){}return (+x)*(+x)'],
  ]
  for (const [name, body] of cases) {
    const src = `export function f(n){const a=new Int32Array([0,3,7,11]);${body}}`
    const native = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 'speed', 'size')) {
      const f = jz(src, { optimize }).exports.f
      for (const n of [0, 1, 3, 4, 5, 3, 0]) is(f(n), native(n), `${name}, O${optimize}, n=${n}`)
    }
    if (name === 'bounded reads' && !onKernel()) {
      const w = compile(src, { optimize: 'speed', wat: true })
      ok(w.includes('i32.mul') && !w.includes('f64.mul'), 'bounded mutable integers multiply before conversion')
    }
  }
})

test('codegen: an assignment bounded whatever its binding held widens the hull; no other does', () => {
  // A ring's index, `w = (w + 1) & 7`: a hull kept only what stayed inside the declaration's, so the
  // index had none and every read of `buf[w]` was one that may miss. Proven, the export returns a
  // Number and is handed to the host as it is (`raw` of jz:release); unproven, the read answers
  // undefined where Node's does.
  const ring = (step, more = '', from = 0, n = 8) => `const buf = new Float64Array(${n}); for (let i = 0; i < ${n}; i++) buf[i] = i + 0.5
let w = ${from}\nexport let f = (x) => { const old = buf[w]; buf[w] = x; ${step}; return old }\n${more}`
  const cases = [
    ['mask', ring('w = (w + 1) & 7'), true],
    ['remainder', ring('w = (w + 1) % 8'), true],
    ['remainder by the length', ring('w = (w + 1) % buf.length'), true],
    ['a step back, masked', ring('w = (w - 1) & 7'), true],
    ['a step of three, masked', ring('w = (w + 3) & 7'), true],
    ['a step back from the top, masked', ring('w = (w - 1) & 7', '', 7), true],
    ['a second writer inside it', ring('w = (w + 1) & 7', 'export let g = () => { w = 2 }'), true],
    ['a second writer inside it, walked first', ring('w = (w + 1) & 7').replace('let w = 0', 'let w = 0\nexport let g = () => { w = 2 }'), true],
    ['a second mask past the first', ring('w = (w + 1) & 7', 'export let g = () => { w = (w + 9) & 15 }', 0, 16), true],
    ['a second remainder past the first', ring('w = (w + 1) % 8', 'export let g = () => { w = (w + 9) % 16 }', 0, 16), true],
    // (a guess an assignment: one that leaves a second time loses the hull)
    ['a second remainder that steps back', ring('w = (w + 1) % 8', 'export let g = () => { w = (w - 9) % 16 }', 0, 16), false],
    ['a step back, remainder', ring('w = (w - 1) % 8'), false],
    ['a wider mask', ring('w = (w + 1) & 15'), false],
    ['a count', ring('w = w + 1'), false],
    ['a fraction', ring('w = (w + 0.5) % 8'), false],
    ['a second writer of anything', ring('w = (w + 1) & 7', 'export let g = (i) => { w = i }'), false],
    ['a second writer past it', ring('w = (w + 1) & 7', 'export let g = () => { w = 8 }'), false],
    ['a compound mask', ring('w++; w &= 7'), false],
  ]
  const raw = (src, optimize) => {
    const sec = WebAssembly.Module.customSections(new WebAssembly.Module(compile(src, { optimize })), 'jz:release')[0]
    return sec ? JSON.parse(new TextDecoder().decode(sec)).raw ?? [] : []
  }
  for (const [name, src, proven] of cases) {
    for (const optimize of ownedLevels(0, 2, 'speed', 'size')) {
      // (the index is the module's own state: an instance of each a level)
      const m = jz(src, { optimize }).exports, native = oracle(src)
      for (let i = 0; i < 20; i++) {
        if (i === 11 && m.g) { m.g(100); native.g(100) }
        is(m.f(i), native.f(i), `${name}, O${optimize}, call ${i}`)
      }
    }
    if (!onKernel()) for (const optimize of levels(2, 'speed')) is(raw(src, optimize).includes('f'), proven, `${name}, O${optimize}: ${proven ? 'the read is in range' : 'the read may miss'}`)
  }
  // The store at the index is the engine's to prove (type/interval-proof.js `carried` reads the hull):
  // told by the bounds test's temporaries, their slots unshared.
  if (!onKernel()) {
    const checked = (src) => /\$[^\s)]*(?:tb[in]|ixv)\d/.test(funcWat(compile(src, { optimize: { level: 'speed', watr: false }, wat: true }), 'f'))
    is(checked(ring('w = (w + 1) & 7')), false, 'mask: the read and the store are unchecked')
    is(checked(ring('w = (w + 1) % 8')), false, 'remainder: the read and the store are unchecked')
    is(checked(ring('w = w + 1')), true, 'a count: checked')
    is(checked(ring('w = (w + 1) & 15')), true, 'a wider mask: checked')
  }
  // a function's own index, in its loop
  const local = `export let f = (n) => { const b = new Float64Array(8); let w = 0, s = 0; for (let i = 0; i < n; i++) { b[w] = i; w = (w + 5) & 7; s += b[w] } return s }`
  for (const optimize of ownedLevels(0, 2, 'speed', 'size')) for (const n of [0, 1, 7, 100]) is(jz(local, { optimize }).exports.f(n), oracle(local).f(n), `local, O${optimize}, n=${n}`)
})

test('codegen: fractional index hulls preserve rounding and require every write', () => {
  const read = 'const j=p|0;s+=a[j]+a[j+1];'
  const loop = (start, step) => `let p=${start},s=0;for(let i=0;i<(n&31);i++){${read}${step}}return [p,s]`
  const cases = [
    ['positive', loop('1', 'p+=STEP;')],
    ['negative', loop('11', 'p-=STEP;')],
    ['tiny', loop('1', 'p+=Number.MIN_VALUE;')],
    ['signed zero', loop('-0', 'p+=-0;')],
    ['upper boundary', loop('2147483646.75', 'p+=0.75;')],
    ['lower boundary', loop('-2147483647.75', 'p-=0.75;')],
    ['NaN', loop('NaN', 'p+=STEP;')],
    ['infinity', loop('Infinity', 'p+=STEP;')],
    ['unknown step', loop('1', 'p+=n;')],
    ['multiple steps', loop('1', 'p+=STEP;p-=0.15;p++;')],
    ['conditional steps', loop('1', 'if(i&1)p+=STEP;else p+=1.5;')],
    ['continue', loop('1', 'if(i&1)continue;p+=STEP;')],
    ['opposing integer steps with continue', `let p=1,s=0;for(let i=0;i<(n&31);i++){p++;if(i&1)continue;${read}p--}return[p,s]`],
    ['opposing negative steps with continue', `let p=14,s=0;for(let i=0;i<(n&31);i++){p--;if(i&1)continue;${read}p++}return[p,s]`],
    ['opposing fractional steps with continue', `let p=1,s=0;for(let i=0;i<(n&31);i++){p+=1.5;if(i&1)continue;${read}p-=1.5}return[p,s]`],
    ['opposing short-circuit steps', loop('1', 'p++;(i&1)||p--;')],
    ['closure writes', `let p=1,s=0;const change=()=>{p=100};for(let i=0;i<(n&31);i++){${read}p+=STEP;if(i===1)change()}return[p,s]`],
    ['header write', `let p=1,s=0;for(let i=0;i<(n&31);i++,p+=n){${read}p+=STEP;}return[p,s]`],
    ['nested without reset', `let p=1,s=0;for(let r=0;r<(n&7);r++)for(let i=0;i<16;i++){${read}p+=STEP}return[p,s]`],
    ['nested reset', `let s=0;for(let r=0;r<(n&7);r++){let p=1;for(let i=0;i<16;i++){${read}p+=STEP}}return[0,s]`],
    ['consecutive fractional loops', `let p=1,s=0;for(let i=0;i<20;i++)p+=STEP;for(let i=0;i<(n&31);i++){${read}p+=STEP}return[p,s]`],
    ['consecutive integer loops', `let p=1,s=0;for(let i=0;i<12;i++)p++;for(let i=0;i<(n&7);i++){${read}p++}return[p,s]`],
    ['shadowed constant', `const STEP=1.5;${loop('1', 'p+=STEP;')}`],
  ]
  for (const [name, body] of cases) {
    const src = `const STEP=0.3103103103103103;export function f(n){const a=new Float64Array(16);for(let i=0;i<16;i++)a[i]=(i-3)*0.125;${body}}`
    const native = oracle(src).f
    for (const optimize of ownedLevels(0, 2, 'speed', 'size')) {
      const f = jz(src, { optimize }).exports.f
      for (const n of [0, 1, 2, 3, 15, 30, 31, 31, 2, 0])
        is(f(n), native(n), `${name}, O${optimize}, n=${n}`)
    }
  }
})

test('codegen: Uint32Array arithmetic stays f64 — no i32 wrap at 2^32', () => {
  // The typed-array i32-read narrowing must NOT apply to Uint32Array, whose element can
  // exceed signed-i32 range: `U[0] + 1` at 2^32-1 is 4294967296, not a wrapped 0. exprType
  // flags a Uint32 read as unsigned so +/-/* widen to f64 (bitwise/store consumers stay i32).
  const { exports } = jz(`
    let U = new Uint32Array(4)
    export let setup = () => { U[0] = 4294967295 }
    export let add1 = () => U[0] + 1`, { optimize: 'speed' })
  exports.setup()
  is(exports.add1(), 4294967296, 'Uint32 read + 1 does not wrap at 2^32')
})

test('codegen: f64-strided index does NOT force its counter to i32', () => {
  // Guard against over-narrowing: when the index carries a genuinely-f64 operand
  // (here `w` is an exported-function param, fixed f64 by the host ABI), the access
  // truncs no matter what, so keeping the counter i32 would add a compare-convert
  // per iteration for zero trunc savings (a net loss — the game-of-life regression).
  // The counter must keep widening to f64 exactly as before the auto-narrow rule.
  // (A *global* stride is now inferred i32 — that's the integer-global inference win,
  // covered by the rfft/game-of-life example byte-checks; this guards the f64 case.)
  const wat = compile(`
    let mem;
    export let init = (k) => { mem = new Float64Array(k*k); return mem; };
    export let run = (w, n) => { let y = 0; while (y < n) { mem[y * w] = 1.0; y++; } };
  `, { wat: true })
  const run = funcWat(wat, 'run')
  ok(/\(local \$(__inl\d+_)?y f64\)/.test(run), 'counter behind an f64-strided index still widens to f64')
})

test('codegen: global storage requires a complete integer-width proof', () => {
  // A loop comparison observes the whole Number, including fractions and wide
  // values. Only half's unsigned shift proves signed-word magnitude here.
  const decl = (wat, g) => {
    const lines = wat.split('\n')
    const i = lines.findIndex(l => new RegExp(`global \\$${g}\\b`).test(l))
    return i < 0 ? '' : lines[i + 1].trim()
  }
  const src = `
    let N = 0, half = 0, bSi = 0, width = 0, offset = 0, scale = 0;
    let mem;
    export let init = (n, w, h) => {
      N = n; half = n >>> 1; bSi = 2.0 / n;
      width = w; offset = width * h; scale = bSi * 2;
      mem = new Float64Array(8).fill(1);
    };
    export let sum = () => {
      let s = 0.0;
      for (let i = 0; i < N; i++) { s += mem[i]; if(i===4)break }
      for (let i = 0; i < half; i++) { s += mem[i]; if(i===4)break }
      for (let i = 0; i < width; i++) { s += mem[i]; if(i===4)break }
      for (let i = 0; i < offset; i++) { s += mem[i]; if(i===4)break }
      return s + bSi + scale;
    };
  `
  const wat = compile(src, {wat:true})
  is(decl(wat, 'N'), '(mut f64)', 'N preserves the entire parameter')
  is(decl(wat, 'half'), '(mut i32)', 'half (>>> shift) → i32')
  is(decl(wat, 'width'), '(mut f64)', 'width preserves fractions and wide bounds')
  is(decl(wat, 'offset'), '(mut f64)', 'offset preserves the full product')
  is(decl(wat, 'bSi'), '(mut f64)', 'bSi (2.0 / n) stays f64 — provably fractional')
  is(decl(wat, 'scale'), '(mut f64)', 'scale (refs fractional bSi) stays f64 via fixpoint')
  const host=oracle(src)
  for (const optimize of levels(0,1,2,3,'size')) {
    const got=jz(src,{optimize}).exports
    for(const args of [[0,0,0],[3,2,2],[2.5,1.5,2],[4294967296,4294967296,2],[-4294967296,-1,2],[NaN,NaN,1],[Infinity,1,1],[3,2,2],[0,0,0]]) {
      got.init(...args);host.init(...args)
      is(got.sum(),host.sum(),`O${optimize}: globals from ${args}`)
    }
  }
})

test('codegen: a guarded global snapshot makes the fast loop guard pure-i32', () => {
  if (belowOpt(2)) return  // integer facts come from the interval fixpoints, a level-2 pass (optimize/config.js)
  if (onWasi()) return  // wasi: run-reserved renames locals
  // The original global remains f64; a proven snapshot supplies the word bound.
  const wat = compile(`
    let N = 0; let x;
    export let init = (k) => { N = k; x = new Float64Array(k); return x; };
    export let run = () => { let s = 0.0; let i = 0; while (i < N) { s += x[i]; i++; } return s; };
  `, { wat: true })
  const run = wat.match(/\(func \$run[\s\S]*?\n  \)/)?.[0] || ''
  // The guard may ship as lt_s (top-test) or ge_s (exit-inverted br_if) — both are
  // the pure-i32 compare this pin demands; the property is NO f64 widening per iter.
  ok(/i32\.(lt|ge)_s/.test(run), 'guard is a pure-i32 compare')
  ok(!run.includes('f64.convert_i32_s'), 'no per-iteration i32→f64 widening in run')
  ok(!/f64\.(lt|le|gt|ge)/.test(firstLoopArm(run)), 'the guarded loop counter stays i32')
})

test('codegen: typed-array global base decode hoists out of the stencil loop', () => {
  if (belowOpt(2)) return  // promoteGlobals + hoistGlobalPtrOffset are level-2 passes (level 1 = treeshake/sortLocalsByUse/fusedRewrite only)
  // A typed-array global indexed N times per cell expands each access to a
  // `(i32.wrap_i64 (i64.and (i64.reinterpret_f64 (local.get $_pg)) MASK))` decode of
  // the NaN-boxed pointer. Regression for watercolor's Gauss-Seidel pressure solve (5
  // reads/cell × millions of cells): 0.91× → 1.02× over V8 once the per-element
  // reinterpret/and/wrap vanished.
  const wat = compile(`
    let p, N = 0
    export let init = (n) => { N = n; p = new Float64Array(n); return p }
    export let run = () => {
      let i = 1
      while (i < N - 1) { p[i] = (p[i-1] + p[i] + p[i+1]) * 0.5; i = i + 1 }
    }
  `, { wat: true })
  // (folded whole: a word's guard may read its bound from a pooled float global)
  const run = foldWords(parseWat(wat)).find(n => Array.isArray(n) && n[0] === 'func' && typeof n[1] === 'string' && n[1].startsWith('$run')) || []
  let decodes = 0, loopDecodes = 0
  const asked = new Set(), words = new Set()
  // (a pointer the speed tier holds as a word, optimize/word-reads.js, is the box's bits under a local's name)
  const bits = (n) => n?.[0] === 'local.tee' ? bits(n[2]) : n?.[0] === 'local.get' ? words.has(n[1]) : ['i64.and', 'i64.reinterpret_f64'].includes(n?.[0])
  walkWat(run, (n) => { if ((n[0] === 'local.set' || n[0] === 'local.tee') && n[2]?.[0] === 'i64.reinterpret_f64' && n[2][1]?.[0] === 'global.get') words.add(n[1]) })
  walkWat(run, (n, inside) => {
    // A null check reads the low word too, under a test of zero; only extracting an offset decodes a base.
    if (n[0] === 'i32.eqz') { if (n[1]?.[0] === 'i32.wrap_i64') asked.add(n[1]); return }
    if (n[0] !== 'i32.wrap_i64' || asked.has(n) || !bits(n[1])) return
    decodes++
    if (inside) loopDecodes++
  })
  is(loopDecodes, 0,
    'no per-access pointer decode inside the loop — base is hoisted to entry')
  // Exactly one decode survives: the entry snapshot of the buffer base.
  is(decodes, 1, 'base decoded once at function entry')
  // Correctness floor: identical to the same source run as plain JS.
  const { exports } = jz(`
    let p, N = 0
    export let init = (n) => { N = n; p = new Float64Array(n); return p }
    export let run = () => {
      let i = 1
      while (i < N - 1) { p[i] = (p[i-1] + p[i] + p[i+1]) * 0.5; i = i + 1 }
    }
  `)
  let p, N = 0
  const init = (n) => { N = n; p = new Float64Array(n); return p }
  const jsRun = () => { let i = 1; while (i < N - 1) { p[i] = (p[i-1] + p[i] + p[i+1]) * 0.5; i = i + 1 } }
  const wp = exports.init(16); init(16)
  for (let i = 0; i < 16; i++) p[i] = wp[i] = i * 0.5  // seed both buffers identically
  exports.run(); jsRun()
  for (let i = 0; i < 16; i++) ok(Math.abs(wp[i] - p[i]) < 1e-9, `cell ${i}: ${wp[i]} ~ ${p[i]}`)
})

test('codegen: ping-pong double-buffer base decode hoists per-loop (volatile global)', () => {
  if (belowOpt(2)) return  // hoistGlobalPtrOffset base-decode hoist is a level-2 pass (not in the level-1 preset)
  // The wireworld / cellular-automaton shape: two grids `a`/`b` swapped each frame (`a =
  // b; b = tmp`).
  const wat = compile(`
    let W = 0, a, b
    export let init = (n) => { W = n; a = new Int32Array(n); b = new Int32Array(n); return a }
    export let step = () => {
      let i = 1
      while (i < W - 1) { b[i] = a[i-1] + a[i] + a[i+1]; i = i + 1 }
      let t = a; a = b; b = t          // ping-pong swap → a, b are volatile
      let s = 0, j = 0
      while (j < W) { s = s + a[j]; j = j + 1 }   // reads the swapped grid
      return s
    }
  `, { wat: true })
  const step = wat.match(/\(func \$step[\s\S]*?\n  \)/)?.[0] || ''
  // No per-element pointer decode survives inside either loop — both are hoisted to
  // their own pre-header (the first reads pre-swap `a`, the second the post-swap `a`).
  let inLoop = 0
  walkWat(parseWat(step), (n, inside) => { if (inside && n[0] === 'i64.and' && n[1]?.[0] === 'i64.reinterpret_f64' &&
    n[1][1]?.[0] === 'global.get' && (n[1][1][1] === '$a' || n[1][1][1] === '$b')) inLoop++ })
  is(inLoop, 0, 'volatile double-buffer base decode is hoisted out of every loop')
  // Correctness floor: identical to the same source as plain JS, across a swap.
  const { exports } = jz(`
    let W = 0, a, b
    export let init = (n) => { W = n; a = new Int32Array(n); b = new Int32Array(n); return a }
    export let step = () => {
      let i = 1
      while (i < W - 1) { b[i] = a[i-1] + a[i] + a[i+1]; i = i + 1 }
      let t = a; a = b; b = t
      let s = 0, j = 0
      while (j < W) { s = s + a[j]; j = j + 1 }
      return s
    }
  `)
  const wa = exports.init(8)
  for (let i = 0; i < 8; i++) wa[i] = i + 1   // a = [1..8]
  // b[i] = a[i-1]+a[i]+a[i+1] for i=1..6 → [0,6,9,12,15,18,21,0]; swap; sum = 81.
  is(exports.step(), 81, 'stencil-then-swap sum matches JS exactly')
})

test('codegen: narrowUint32 hash accumulator stays pure i32 (no f64 round-trip)', () => {
  if (belowOpt(2)) return  // integer facts come from the interval fixpoints, a level-2 pass (optimize/config.js)
  // FNV/PRNG hot path: every read of `h` is funnelled through a `>>>` (ToUint32)
  // sink via bit-faithful ops, so narrowUint32 keeps `h` an unsigned i32 local.
  // The mix must compile to i32.add/xor/shl — never f64 — else the loop pays a
  // convert_i32_u round-trip per op. (Regression: a uint32-widening guard once
  // fired on these `.unsigned` reads, emitting f64.add/convert on the hot path.)
  // An i32 loop bound (`n | 0`) keeps the counter i32, so the only legal f64 op
  // is the single convert_i32_u that reboxes the uint32 result at the boundary.
  const wat = foldWords(compile(`
    export let hash = (n) => {
      let h = 2166136261
      for (let i = 0; i < (n | 0); i = i + 1) {
        h = (h ^ i) >>> 0
        h = (h + (h << 1) + (h << 4)) >>> 0
      }
      return h >>> 0
    }`, { wat: true }))
  const n = (re) => (wat.match(re) || []).length
  is(n(/f64\.add/g), 0, 'no f64.add on the accumulator hot path')
  is(n(/f64\.mul/g), 0, 'no f64.mul on the accumulator hot path')
  is(n(/f64\.convert/g), 1, 'only the return-boundary convert_i32_u widens')
  ok(n(/i32\.xor/g) >= 1 && n(/i32\.shl/g) >= 1, 'mix uses i32 bitwise ops')
})

test('codegen: f64 threshold in a recurrence lowers to a branchless select at speed', () => {
  // `err = acc - (acc >= t)` emits `f64.sub(acc, f64.convert_i32_s(f64.ge …))`. Pin:
  // fires at speed, stays a convert at the default level, and the value is unchanged
  // either way.
  const src = `
    let buf = new Float64Array(256)
    export let sweep = (n) => {
      let i = 0, acc = 0.3
      while (i < (n | 0)) {
        let on = acc >= 0.5 ? 1 : 0
        acc = buf[i] + (acc - on) * 0.4375
        i = i + 1
      }
      return acc
    }`
  const n = (w, re) => (w.match(re) || []).length
  // Root F versioning wraps the loop; the recurrence contract is the $sweep FAST
  // arm's (paren-matched — the arm holds the select under test; the cold checked
  // twin legitimately converts).
  const sweepArm = (w) => {
    const f = w.match(/\(func \$sweep[\s\S]*?\n  \)/)?.[0] ?? w
    return firstLoopArm(f)
  }
  // (the select is read by its literal, kept inline: the speed tier pools float literals otherwise)
  const watSpeed = sweepArm(compile(src, { wat: true, optimize: { level: 'speed', poolFloats: false } }))
  const watDefault = sweepArm(compile(src, { wat: true, optimize: 2 }))  // pin level 2 (pass off) — JZ_TEST_OPTIMIZE must not flip the gated half of this codegen pin
  // The versioned twin shares the source-named $on, so the local has one comparison
  // definition per loop copy; every definition a comparison is the pass's proof.
  ok(/\(select\s*\(f64\.sub \(local\.get \$acc\) \(f64\.const 1\)\)/.test(watSpeed), 'speed: threshold lowered to a select over acc')
  is(n(watSpeed, /f64\.convert_i32_s \(local\.get \$on\)/g), 0, 'speed: the threshold never leaves the f64 domain')
  is(n(watDefault, /f64\.convert_i32_s \(local\.get \$on\)/g), 1, 'default level keeps the convert (pass is speed-gated)')
  // Same number either way (semantics-preserving rewrite).
  const fast = jz(src, { optimize: 'speed' }).exports.sweep(200)
  const base = jz(src, { optimize: 2 }).exports.sweep(200)
  is(fast, base, 'select form computes the identical result')

  // Guard: a PARAM reassigned once by a comparison is NOT treated as boolean — its
  // incoming arg is unconstrained, so an earlier `f64 - param` read isn't `cond?1:0`.
  const psrc = `let buf = new Float64Array(64)
    export let h = (k) => { let pre = buf[0] - k; k = buf[1] >= buf[2] ? 1 : 0; return buf[k] + pre }`
  is(jz(psrc, { optimize: 'speed' }).exports.h(5), -5, 'param read subtracts its value, not select(param)')
})

test('codegen: named index feeder hoists the row product out of its fast loop', () => {
  if (belowOpt(2)) return  // integer facts come from the interval fixpoints, a level-2 pass (optimize/config.js)
  // py*w can exceed the exact integer range. Preserve Number multiplication
  // once per row; the guarded hot loop must not repeat it for each element.
  const wat = compile(`
    let img = new Float64Array(4096)
    export let sum = (W, H) => {
      let w = W | 0, h = H | 0, py = 0, s = 0.0
      while (py < h) {
        let qx = 0
        while (qx < w) {
          let idx = py * w + qx
          s = s + img[idx]
          qx = qx + 1
        }
        py = py + 1
      }
      return s
    }`, { wat: true })
  const sum = funcWat(wat, 'sum')
  const fn = firstLoopArm(sum)
  // Root F versioning: the checked twin's f64 paths are by design — measure the
  // FAST arm (paren-matched: the arm holds its own ifs)
  const n = (re) => (fn.match(re) || []).length
  is(n(/i32\.trunc_sat_f64_s/g), 0, 'no signed-i32 saturating conversion of the index')
  is(n(/f64\.mul/g), 0, 'no row multiplication in the hot element loop')
  ok(sum.includes('f64.mul'), 'the row product retains Number rounding outside the hot loop')
  ok(fn.includes('f64.load'), 'the measured arm actually reads image elements')
})

test('codegen: unknown-receiver index with NUMBER key guards receiver kind once, not per-key is_str_key', () => {
  // `a[i]` on an untyped param `a` with a known-NUMBER index (loop counter) can
  // never be a string key — the CALL SITE's runtime `__is_str_key` dispatch over
  // the KEY is statically dead and never emitted. But the RECEIVER's kind is
  // still unproven: an OBJECT/HASH receiver with a numeric-looking key must
  // ToPropertyKey-probe dyn-props, not silently read undefined through
  // __typed_idx's unrelated __len bounds check (re-audit #5 finding #1,
  // 2026-07-30 — `o={}; o['1']=9; o[n]` for a proven-NUMBER local `n` used to
  // read undefined).
  // (The receiver is read off a host object, a value of any kind. An export's own array parameter is
  // no such receiver: the boundary types it, also where the module calls the export, narrow/param-abi.js
  // splitHostEntries.)
  const unopt = compile(`
    const f = (a) => { let s = 0; for (let i = 0; i < 100; i++) s = s + (a[i] | 0); return s }
    export let g = (o) => f(o.list) + f(o.other)
  `, { wat: true, optimize: { level: 0, inlineDynCalls: true } })
  const fUnopt = unopt.match(/\(func \$f[\s\S]*?\n  \)/)?.[0] || ''
  const nu = (re) => (fUnopt.match(re) || []).length
  is(nu(/__is_str_key/g), 0, 'NUMBER key never needs the call-site string-key dispatch')
  ok(nu(/call \$__ptr_type\b/g) >= 1, 'receiver pointer-kind is tag-tested')
  is(nu(/call \$__typed_idx\b/g), 1, 'ARRAY/TYPED receiver still takes the lean typed-index read')
  is(nu(/call \$__dyn_get_(?:expr|any)\b/g), 1, 'OBJECT/HASH receiver takes the ToPropertyKey dyn-props read')

  if (belowOpt(1)) return
  // Optimized shape: watr's inliner may dissolve __typed_idx (and, in this
  // isolated single-call-site snippet, __dyn_get_expr too) entirely into $f —
  // the pin's intent is that the ARRAY hot arm stays a raw i32 index, no f64
  // round-trip of $i: either the helper call with the raw index, or a fully
  // inlined load with no boxing of $i.
  const wat = compile(`
    const f = (a) => { let s = 0; for (let i = 0; i < 100; i++) s = s + (a[i] | 0); return s }
    export let g = (o) => f(o.list) + f(o.other)
  `, { wat: true })
  const fMatch = wat.match(/\(func \$f[\s\S]*?\n  \)/)?.[0] || ''
  ok(/\$__typed_idx[\s\S]*?\(local\.get \$i\)/.test(fMatch)
    || (/(f64|i32)\.load/.test(fMatch) && !/f64\.convert_i32_s \(local\.get \$i\)/.test(fMatch)),
    'reads with the raw i32 index')
})

test('codegen: receiver proven ARRAY-or-TYPED across disagreeing call sites drops the guard entirely', () => {
  // Named follow-up to the numeric-key unknown-receiver soundness fix (9f46d517,
  // re-audit #5 finding #1): a helper called once with a plain Array and once
  // with a Float64Array can't get an exact-kind `val` consensus (the two sites
  // disagree) — but BOTH kinds take the SAME __typed_idx fast arm, so the
  // guard's ptrTypeEq test is provably dead weight. reps.js recvArrTyped /
  // narrow.js hardParamRecvArrTyped fold this CLASS (not exact-kind) consensus;
  // module/array.js's numeric-key guard sites collapse straight to the bare
  // __typed_idx call when it holds. `recv` is looped (3 statements) so watr's
  // small-function inliner can't dissolve the call sites and hide the effect.
  const wat = compile(`
    function recv(x, i) { let s = 0; for (let k = 0; k < 3; k = k + 1) s = s + x[i] + k; return s + x[i] }
    export let f = (n, kind) => {
      let acc = 0
      if (kind === 1) {
        let a = []
        for (let i = 0; i < n; i = i + 1) a.push(i * 2.5)
        for (let i = 0; i < n; i = i + 1) acc = acc + recv(a, i)
      } else {
        let b = new Float64Array(n)
        for (let i = 0; i < n; i = i + 1) b[i] = i * 1.5
        for (let i = 0; i < n; i = i + 1) acc = acc + recv(b, i)
      }
      return acc
    }
  // (the one body for both kinds: where each kind's callers have a copy of the helper, test/array-kinds.js, neither asks)
  `, { wat: true, optimize: { level: 2, splitArrayKinds: false } })
  ok((wat.match(/\$__typed_idx/g) || []).length >= 1,
    'still takes the lean typed-index read')
  RECV_ARR_TYPED = wat
})
let RECV_ARR_TYPED
// The loop copy for the ARRAY kind (plan splitLoopKinds) reads `x[i]` through
// module/array.js's arrayPropertyLoad, whose cold arm answers a key outside the
// index domain (`x[-1]`, `x[1.5]`) by ToPropertyKey: the summary cannot prove
// the array carries no numeric property, because a parameter of two kinds keeps
// no cell for either (summary/kind.js: two tags, UNKNOWN parameter). The js
// host names the arm `__dyn_get_any`, wasi `__dyn_get_expr`.
test.todo('codegen: the ARRAY copy of a two-kind receiver proves its numeric properties absent', () => {
  is((RECV_ARR_TYPED.match(/\$__dyn_get_(?:expr|any)/g) || []).length, 0,
    'ARRAY-or-TYPED receiver class proof drops the dynamic-get cold arm entirely')
})

test('codegen: genuinely unproven receiver (ARRAY vs OBJECT) keeps the numeric-key guard', () => {
  // Soundness converse of the pin above: when call sites disagree with a kind
  // OUTSIDE {ARRAY, TYPED} (here OBJECT), recvArrTyped must NOT fire — the
  // guard (and its __dyn_get_expr ToPropertyKey fallback) has to stay, or an
  // object-receiver numeric-key read would silently misread through
  // __typed_idx's unrelated __len bounds check (the exact class 9f46d517 fixed).
  const src = `
    function recv(x, i) { let s = 0; for (let k = 0; k < 3; k = k + 1) s = s + x[i] + k; return s + x[i] }
    export let f = (n, kind) => {
      let acc = 0
      if (kind === 1) {
        let a = []
        for (let i = 0; i < n; i = i + 1) a.push(i * 2.5)
        for (let i = 0; i < n; i = i + 1) acc = acc + recv(a, i)
      } else {
        let o = {}
        for (let i = 0; i < n; i = i + 1) o[i] = i * 10
        for (let i = 0; i < n; i = i + 1) acc = acc + recv(o, i)
      }
      return acc
    }
  `
  const wat = compile(src, { wat: true, optimize: 2 })
  ok((wat.match(/\$__dyn_get_(?:expr|any)/g) || []).length >= 1,
    'ARRAY-vs-OBJECT disagreement keeps the ToPropertyKey dyn-props fallback')
  // Value-correctness: o[i] for i in [0,n) is a genuine dyn-props hit, not undefined.
  const inst = jz(src)
  const jsRecv = (x, i) => { let s = 0; for (let k = 0; k < 3; k = k + 1) s = s + x[i] + k; return s + x[i] }
  const jsF = (n, kind) => {
    let acc = 0
    if (kind === 1) {
      let a = []
      for (let i = 0; i < n; i++) a.push(i * 2.5)
      for (let i = 0; i < n; i++) acc = acc + jsRecv(a, i)
    } else {
      let o = {}
      for (let i = 0; i < n; i++) o[i] = i * 10
      for (let i = 0; i < n; i++) acc = acc + jsRecv(o, i)
    }
    return acc
  }
  is(inst.exports.f(5, 1), jsF(5, 1), 'ARRAY branch value-correct')
  is(inst.exports.f(5, 2), jsF(5, 2), 'OBJECT branch value-correct')
})

test('codegen: pure scalar function — minimal binary', () => {
  const wasm = compile('export let add = (a, b) => a + b')
  // Pure scalar: no arrays, strings, objects. Should be tiny.
  ok(wasm.byteLength < 150, `pure scalar add should be < 150 bytes, got ${wasm.byteLength}`)
})

test('compile profile reports timings without changing output bytes', () => {
  if (onKernel()) return  // kernel: host {profile} option doesn't reach the single-source self-compile
  const src = 'export let add = (a, b) => a + b'
  const otherSrc = 'export let mul = (a, b) => a * b'
  const plain = compile(src)
  const otherPlain = compile(otherSrc)
  const emptyPlain = compile('')
  const sameBytes = (actual, expected, label) => {
    is(actual.byteLength, expected.byteLength, `${label} byte lengths match`)
    ok(actual.every((byte, i) => byte === expected[i]), `${label} bytes match`)
  }
  const profile = {}
  const profiled = compile(src, { profile })
  sameBytes(profiled, plain, 'profiled A and plain A')
  if (!onWasi()) is(new WebAssembly.Instance(new WebAssembly.Module(profiled)).exports.add(3, 4), 7,
    'profiled A preserves its semantic output')
  const entries = profile.entries.length
  sameBytes(compile(src), plain, 'plain A after profiled A')
  sameBytes(compile(otherSrc), otherPlain, 'plain B after profiled A')
  if (!onWasi()) is(new WebAssembly.Instance(new WebAssembly.Module(otherPlain)).exports.mul(3, 4), 12,
    'different B preserves its semantic output')
  const emptyProfile = {}
  const profiledEmpty = compile('', { profile: emptyProfile })
  sameBytes(profiledEmpty, emptyPlain, 'profiled empty source and plain empty source')
  ok(emptyProfile.entries.length > 0, 'zero-work source still reports compiler phases')
  is(profile.entries.length, entries, 'later plain compiles do not reuse the prior profile sink')
  for (const name of ['parse', 'prepare', 'compile', 'plan', 'watrCompile'])
    ok(typeof profile.totals?.[name] === 'number', `expected ${name} timing`)
  ok(profile.totals.compile >= profile.totals.plan, 'compile timing should include plan timing')
})

test('compile names emits wasm function name section', () => {
  if (onKernel()) return  // kernel: the host names option doesn't reach the single-source self-compile
  // (a recursion of two calls: one of a single call is a loop at level 3, and has no function)
  const src = 'let helper = (x) => x <= 1 ? 1 : helper(x - 1) + helper(x - 2); export let add = (a, b) => helper(a) + b'
  const plain = compile(src)
  is(WebAssembly.Module.customSections(new WebAssembly.Module(plain), 'name').length, 0)

  const named = compile(src, { names: true })
  const names = functionNames(named).map(([, name]) => name)
  // `add` has a dynamic (i64) param so it's boundary-wrapped: the exported entry is the
  // `$add$exp` thunk (the inner single-use body inlines into it). Either name proves the
  // export is present in the name section.
  ok(names.includes('add') || names.includes('add$exp'), 'exported function name should be present')
  ok(names.includes('helper'), 'internal function name should be present')
})

test('helper counters are opt-in and resettable', async () => {
  if (onKernel()) return  // kernel: host-only profiling option is not in the self-compile ABI
  const src = `
    export const main = () => {
      const xs = []
      xs.push(1)
      xs.push(2)
      return xs.length
    }
  `
  const plain = await WebAssembly.instantiate(compile(src, { optimize: false }))
  ok(!plain.instance.exports.__hc_arr_push1, 'plain output should not export helper counters')

  const profiled = await WebAssembly.instantiate(compile(src, { optimize: false, helperCounters: true }))
  const e = profiled.instance.exports
  ok(e.__hc_arr_push1, 'profiled output should export helper counters')
  ok(e.__helper_counts_reset, 'profiled output should export a counter reset helper')
  is(e.__hc_arr_push1.value, 0n)
  is(e.main(), 2)
  ok(e.__hc_arr_push1.value >= 2n, 'Array.push helper counter should increment')
  e.__helper_counts_reset()
  is(e.__hc_arr_push1.value, 0n)
})

test('helper callsite counters attribute dynamic helper calls', async () => {
  if (onKernel()) return  // kernel: host-only profiling option is not in the self-compile ABI
  const src = `
    export const main = () => {
      const xs = []
      xs.push(1)
      xs.push(2)
      return xs.length
    }
  `
  const plain = await WebAssembly.instantiate(compile(src, { optimize: false }))
  ok(!Object.keys(plain.instance.exports).some(k => k.startsWith(HELPER_SITE_PREFIX)),
    'plain output should not export helper callsite counters')

  const profiled = await WebAssembly.instantiate(compile(src, { optimize: false, helperCallsites: 'arr_push1' }))
  const e = profiled.instance.exports
  const sites = Object.entries(e).filter(([k, v]) => k.startsWith(HELPER_SITE_PREFIX) && typeof v?.value === 'bigint')
  ok(sites.some(([k]) => k.includes(':arr_push1:main')), 'profiled output should name the helper and owning function')
  const before = Object.fromEntries(sites.map(([k, v]) => [k, v.value]))
  is(e.main(), 2)
  const pushCount = sites
    .filter(([k]) => k.includes(':arr_push1:main'))
    .reduce((n, [k, v]) => n + (v.value - before[k]), 0n)
  ok(pushCount >= 2n,
    'callsite counter should increment dynamically')
})

test('codegen: runtime .length does not eagerly decode pointer offset', () => {
  if (onKernel()) return  // kernel WAT shape differs; in-process leg owns shape checks
  const wat = compile('export let f = (x) => x.length', { wat: true, optimize: false })
  // (the head answers an array and a string in line; its tail is the whole dispatch)
  const helperBody = funcWat(wat, '__length', '__length.value') + funcWat(wat, '__length_tail', '__length.value_tail')
  ok(helperBody, 'expected $__length helper in WAT')
  ok(/\$__len\b/.test(helperBody), '$__length should still delegate non-string length to $__len')
  is((helperBody.match(/\$__ptr_offset\b/g) || []).length, 0,
    '$__length should not eagerly call $__ptr_offset before the string/non-string branch')
})

test('codegen: statement array push skips dropped return length reload', () => {
  if (onKernel()) return  // kernel WAT shape differs; in-process leg owns shape checks
  const stmtWat = compile('export let f = () => { let xs = []; xs.push(1); return 7 }', { wat: true, optimize: false })
  const stmtBody = stmtWat.match(/\(func \$f[\s\S]*?^  \)/m)?.[0] || ''
  ok(stmtBody, 'expected $f function in WAT')
  is((stmtBody.match(/\$__arr_push1\b/g) || []).length, 1, 'statement push should use the known-array helper')
  is((stmtBody.match(/\$__ptr_offset\b/g) || []).length, 0, 'statement push should not reload length for a dropped result')

  const exprWat = compile('export let f = () => { let xs = []; return xs.push(1) }', { wat: true, optimize: false })
  const exprBody = funcWat(exprWat, 'f')
  is((exprBody.match(/\$__arr_push1\b/g) || []).length, 1, 'expression push should use the same known-array helper')
  is((exprBody.match(/\$__ptr_offset\b/g) || []).length, 1, 'expression push still reloads length for the JS return value')

  const helperBody = funcWat(exprWat, '__arr_push1')
  is((helperBody.match(/\$__ptr_offset\b/g) || []).length, 0,
    '__arr_push1 should inline its hot forwarding-aware offset decode')
  ok(helperBody.includes('$__ptr_offset_fwd'),
    '__arr_push1 should still use the shared cold forwarding chase')
})

// JSON shape inference (ctx.scope.constStrs)
//
// Bench convention writes `let SRC = '{...}'` to defeat compile-time JSON.parse
// folding. The text of a name nothing writes is known across that boundary, so the walk
// side gets direct `f64.load offset=N` slot loads instead of falling back to
// `__dyn_get_*`/`__to_num`/`__is_str_key`.

test('codegen: JSON.parse(let SRC) walk uses slot loads — no __dyn_get/__to_num', () => {
  if (belowOpt(1)) return  // asserts SROA slot loads replaced dynamic dispatch (optimize >= 1)
  const wat = compile(`
    let SRC = '{"items":[{"id":1,"v":10}],"meta":{"k":7}}'
    export let walk = () => {
      let o = JSON.parse(SRC)
      return o.meta.k + o.items[0].v
    }
  `, { wat: true })
  const fMatch = wat.match(/\(func \$walk[\s\S]*?^  \)$/m)
  ok(fMatch, 'expected $walk function in WAT')
  const body = fMatch[0]
  // In-situ dump for the kernel knife-edge (ledger 2026-07-21f): under the
  // env, when the slot-walk claim died, print the emitted body + a literal-arg
  // CONTROL compiled at this exact suite-state point — discriminates "shape
  // channel dead here entirely" vs "this program shape specifically".
  if (process.env?.JZ_DEBUG_KNIFE === '1' &&
      (body.includes('__dyn_get') || body.includes('__to_num') || body.includes('__is_str_key') || !/f64\.load offset=\d+/.test(body))) {
    console.error('[knife] walk body:\n' + body.slice(0, 2000))
    const ctl = compile(`export let walk = () => { let o = JSON.parse('{"meta":{"k":7}}'); return o.meta.k }`, { wat: true })
    const cm = ctl.match(/\(func \$walk[\s\S]*?^  \)$/m)?.[0] || ''
    console.error('[knife] literal-arg control dyn_get=' + (cm.match(/__dyn_get/g) || []).length + ' slots=' + /f64\.load offset=/.test(cm))
  }
  is((body.match(/__dyn_get/g) || []).length, 0)
  is((body.match(/__to_num/g) || []).length, 0)
  is((body.match(/__is_str_key/g) || []).length, 0)
  ok(/f64\.load offset=\d+/.test(body), 'expected direct slot loads')
})

test('codegen: the text of SRC is not known where it is reassigned', () => {
  const wat = compile(`
    let SRC = '{"items":[{"id":1}],"meta":{"k":7}}'
    export let setIt = (s) => { SRC = s }
    export let walk = () => {
      let o = JSON.parse(SRC)
      return o.meta.k
    }
  `, { wat: true })
  // After reassignment, walk-side must fall back to dynamic property access.
  ok((wat.match(/__dyn_get/g) || []).length > 0,
    'reassigned SRC should not produce slot-load codegen')
})

test('perf: JSON.parse + walk — WASM faster than JS', () => {
  if (onKernel()) return  // kernel: self-compile wasm is unoptimized (no watOptimize); the perf bar assumes level-2 output
  const SRC = '{"items":[{"id":1,"kind":2,"value":10},{"id":2,"kind":3,"value":20},{"id":3,"kind":5,"value":30}],"meta":{"scale":7,"bias":11}}'
  const src = `
    let SRC = '${SRC}'
    export let walk = () => {
      let o = JSON.parse(SRC)
      let items = o.items
      let s = o.meta.bias
      for (let j = 0; j < items.length; j++) {
        let it = items[j]
        s += it.id * o.meta.scale + it.kind + it.value
      }
      return s
    }
  `
  const { exports: { walk } } = jz(src)
  const jsWalk = () => {
    const o = JSON.parse(SRC)
    const items = o.items
    let s = o.meta.bias
    for (let j = 0; j < items.length; j++) {
      const it = items[j]
      s += it.id * o.meta.scale + it.kind + it.value
    }
    return s
  }
  is(walk(), jsWalk())

  // Median of batched samples — total-time bench at this scale (5000×~1.5µs
  // per call) is dominated by GC pauses and bump-allocator memory.grow on
  // slow CI hardware; on a recent run WASM measured 7.8ms vs JS 6.3ms while
  // local probes sit at 0.85× ratio. Aggressive warmup tiers up TurboFan;
  // median across 21 batched samples damps outliers below the 1.2× pin.
  const BATCH = 5000
  const jsRun = () => { for (let i = 0; i < BATCH; i++) jsWalk() }
  const wasmRun = () => { for (let i = 0; i < BATCH; i++) walk() }
  pin(`json walk x${BATCH} median`, jsRun, wasmRun, 21, 1.2, median, 5)
})
test('perf: watr WAT compiler — WASM competitive with JS', async () => {
  if (onWasi() || onKernel()) return  // wasi: host global WebAssembly; kernel: unoptimized self-compile wasm misses the perf bar

  // Bench-shape: jzify-bundled watr.compile vs. native ESM watr.compile, on the
  // same WAT corpus the bench harness uses. On the live bench, jz watr is
  // tied with V8 (1.46ms vs 1.46ms median, within noise). In this stricter
  // micro-pin, jz pays for its bump allocator monotonically growing across
  // calls (V8's GC reclaims between runs). Pin: WASM < JS * 1.5 — a sanity
  // floor, not a victory threshold. True parity needs a per-call arena reset.
  const { readFileSync } = await import('fs')
  const watrSrc = (file) => readFileSync(new URL(`../node_modules/watr/src/${file}`, import.meta.url), 'utf8')
  const ENTRY = {
    './src/compile.js': watrSrc('compile.js'),
    './compile.js':     watrSrc('compile.js'),
    './src/parse.js':   watrSrc('parse.js'),
    './src/print.js':   watrSrc('print.js'),
    './src/polyfill.js':watrSrc('polyfill.js'),
    './src/optimize.js':watrSrc('optimize.js'),
    './src/template.js':watrSrc('template.js'),
    './template.js':    watrSrc('template.js'),
    './encode.js':      watrSrc('encode.js'),
    './const.js':       watrSrc('const.js'),
    './parse.js':       watrSrc('parse.js'),
    './util.js':        watrSrc('util.js'),
  }
  const watrJs = readFileSync(new URL('../node_modules/watr/watr.js', import.meta.url), 'utf8')
  // optimize: 'speed' — max scalar unroll on top of the full L2 watr pipeline. BigInt
  // retirement Slice 1: watr (external npm dependency) has 4 of its own
  // genuinely-unprovable BigInt sites, unreachable from this repo — see test/watr.js's
  // own withRawCarrier for the full rationale; same escape hatch, scoped to this one
  // synchronous jz() call so it can't race a concurrently-running test expecting the
  // default CARRIER_BOX=1 diagnostic to fire.
  const jzWatr = jz(watrJs, { jzify: true, modules: ENTRY, memory: 4096, optimize: 'speed' })
  const { exports: { compile: jzCompile } } = jzWatr
  const { default: jsCompile } = await import('../node_modules/watr/src/compile.js')

  const WAT_CORE = `(module
    (type $bin (func (param i32 i32) (result i32)))
    (func $add (type $bin) (i32.add (local.get 0) (local.get 1)))
    (func $mul (type $bin) (i32.mul (local.get 0) (local.get 1)))
    (func (export "main") (param $n i32) (result i32)
      (local $i i32)
      (local $acc i32)
      (loop $loop
        (local.set $acc (call $add (local.get $acc) (local.get $i)))
        (local.set $acc (i32.xor (local.get $acc) (call $mul (local.get $i) (i32.const 17))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $loop (i32.lt_s (local.get $i) (local.get $n))))
      (local.get $acc)))`
  const WAT_MEMORY = `(module
    (memory (export "memory") 1)
    (data (i32.const 32) "jz-watr-benchmark")
    (func (export "sum") (param $n i32) (result i32)
      (local $i i32)
      (local $acc i32)
      (loop $loop
        (local.set $acc (i32.add (local.get $acc) (i32.load8_u (i32.add (i32.const 32) (local.get $i)))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $loop (i32.lt_s (local.get $i) (local.get $n))))
      (local.get $acc)))`
  const WAT_TABLE = `(module
    (type $ret (func (result i32)))
    (table $tbl 3 funcref)
    (elem (table $tbl) (i32.const 0) funcref $a $b $c)
    (func $a (result i32) (i32.const 11))
    (func $b (result i32) (i32.const 17))
    (func $c (result i32) (i32.const 23))
    (func (export "call") (param $i i32) (result i32)
      (call_indirect $tbl (type $ret) (local.get $i))))`

  const corpus = [WAT_CORE, WAT_MEMORY, WAT_TABLE]
  // The jzified watr.compile is a ~440kB wasm function — V8 needs hundreds of
  // calls before TurboFan tiers up. Bench shape: warm aggressively (1200 wasm
  // calls), then take median of 30 single-iter samples instead of total-time.
  // Median is robust to GC/scheduler spikes; total-time at N=10 swings 0.65×–
  // 0.98× ratio between runs (probed locally) — too tight against a 1.5× pin.
  const ITERS = 24
  const jsRun = () => { for (let k = 0; k < ITERS; k++) jsCompile(corpus[k % 3]) }
  const wasmRun = () => { for (let k = 0; k < ITERS; k++) jzCompile(corpus[k % 3]) }
  // sanity: bytes match for one of the corpora
  const a = jsCompile(WAT_CORE), b = jzCompile(WAT_CORE)
  is(a.length, b.length, 'watr: jz vs native compile binary length')

  // Warmup ~1200 wasm calls so TurboFan is tiered up before measurement.
  pin(`watr (3 corpora x${ITERS}) median`, jsRun, wasmRun, 30, 1.5, median, 50)
})
test('perf: spread + destructure', () => {
  // Four hot patterns where porffor's recent work targets parity. V8's JIT
  // detects [a,b]=[b,a] and stack-elides arrays — jz can't match that without
  // escape analysis, so the pin is "absolute jz time stays bounded" + a logged
  // ratio for visibility, NOT "jz < V8 * k". Reference numbers (Apple Silicon,
  // node 22) show: destruct swap (10k×5): jz 0.6ms, porf 96.4ms — jz 160×
  // faster spread concat (1k×5): jz 0.9ms, porf 45.6ms — jz 51× faster rest sum
  // (10k×5): jz 2.7ms, porf 98.7ms — jz 37× faster object spread (1k×5): jz
  // 0.1ms, porf OOM — jz wins by default. Each pin is over the least of five
  // single calls, at four times the recorded call or more (0.12, 0.18, 0.54 and
  // 0.02 ms): a pause of the machine lengthens one call, and a total over five
  // failed on it (an object spread at 2.2 ms against 2 under a load of 14).
  const N = 5
  const jsBench = (fn, k) => {
    for (let i = 0; i < N; i++) fn(k)
    let least = Infinity
    for (let i = 0; i < N; i++) { const t = performance.now(); fn(k); least = Math.min(least, performance.now() - t) }
    return least
  }

  // 1) Array destructure swap: [a, b] = [b, a]
  const swap = jz(`export let run = (n) => {
    let a = 1, b = 2
    for (let i = 0; i < n; i++) [a, b] = [b, a]
    return a + b
  }`).exports.run
  const swapJs = (n) => { let a = 1, b = 2; for (let i = 0; i < n; i++) [a, b] = [b, a]; return a + b }
  is(swap(10000), swapJs(10000), 'destruct swap parity')
  const swapJsT = jsBench(swapJs, 10000)
  const swapWT = jsBench(swap, 10000)
  console.log(`  destruct swap (10k), least of ${N}: JS ${swapJsT.toFixed(2)}ms, WASM ${swapWT.toFixed(2)}ms, ratio ${(swapJsT / swapWT).toFixed(2)}x`)
  ok(swapWT < 1, `destruct swap: jz ${swapWT.toFixed(2)}ms a call should be < 1ms`)

  // 2) Array spread concat: [...a, x, ...b]
  const concat = jz(`export let run = (n) => {
    let s = 0
    for (let i = 0; i < n; i++) {
      let a = [i, i+1]
      let b = [i+2, i+3]
      let c = [...a, 99, ...b]
      s = s + c[0] + c[2] + c[4]
    }
    return s
  }`).exports.run
  const concatJs = (n) => {
    let s = 0
    for (let i = 0; i < n; i++) {
      const a = [i, i+1], b = [i+2, i+3]
      const c = [...a, 99, ...b]
      s = s + c[0] + c[2] + c[4]
    }
    return s
  }
  is(concat(1000), concatJs(1000), 'spread concat parity')
  const concatJsT = jsBench(concatJs, 1000)
  const concatWT = jsBench(concat, 1000)
  console.log(`  spread concat (1k), least of ${N}: JS ${concatJsT.toFixed(2)}ms, WASM ${concatWT.toFixed(2)}ms, ratio ${(concatJsT / concatWT).toFixed(2)}x`)
  ok(concatWT < 1, `spread concat: jz ${concatWT.toFixed(2)}ms a call should be < 1ms`)

  // 3) Rest param sum: (...nums) => sum
  const rest = jz(`
    let sum = (...nums) => { let s = 0; for (let i = 0; i < nums.length; i++) s = s + nums[i]; return s }
    export let run = (n) => { let s = 0; for (let i = 0; i < n; i++) s = s + sum(1, 2, 3, 4, 5); return s }
  `).exports.run
  const restSum = (...nums) => { let s = 0; for (let i = 0; i < nums.length; i++) s = s + nums[i]; return s }
  const restJs = (n) => { let s = 0; for (let i = 0; i < n; i++) s = s + restSum(1, 2, 3, 4, 5); return s }
  is(rest(10000), restJs(10000), 'rest sum parity')
  const restJsT = jsBench(restJs, 10000)
  const restWT = jsBench(rest, 10000)
  console.log(`  rest sum (10k), least of ${N}: JS ${restJsT.toFixed(2)}ms, WASM ${restWT.toFixed(2)}ms, ratio ${(restJsT / restWT).toFixed(2)}x`)
  ok(restWT < 2.4, `rest sum: jz ${restWT.toFixed(2)}ms a call should be < 2.4ms`)

  // 4) Object spread: { ...base, k: v }
  const obj = jz(`
    let base = { a: 1, b: 2, c: 3 }
    export let run = (n) => {
      let s = 0
      for (let i = 0; i < n; i++) { let o = { ...base, d: i }; s = s + o.a + o.d }
      return s
    }
  `).exports.run
  const objBase = { a: 1, b: 2, c: 3 }
  const objJs = (n) => {
    let s = 0
    for (let i = 0; i < n; i++) { const o = { ...objBase, d: i }; s = s + o.a + o.d }
    return s
  }
  is(obj(1000), objJs(1000), 'object spread parity')
  const objJsT = jsBench(objJs, 1000)
  const objWT = jsBench(obj, 1000)
  console.log(`  object spread (1k), least of ${N}: JS ${objJsT.toFixed(2)}ms, WASM ${objWT.toFixed(2)}ms, ratio ${(objJsT / objWT).toFixed(2)}x`)
  ok(objWT < 0.4, `object spread: jz ${objWT.toFixed(2)}ms a call should be < 0.4ms`)
})

test('codegen: .length hoisted out of for-loop', () => {
  const wat = compile('export let f = (arr) => { let buf = new Float64Array(arr); let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i]; return s }', { wat: true })
  // Scope to user function $f, then find its outer for-loop body
  const fMatch = wat.match(/\(func \$f[\s\S]*?^\s\s\)$/m)
  ok(fMatch, 'expected $f function in WAT')
  const loopMatch = fMatch[0].match(/\(loop[^]*?\(br(_if)? \$loop/s)
  if (loopMatch) {
    const lenCalls = (loopMatch[0].match(/__len|__length/g) || []).length
    ok(lenCalls === 0, `expected 0 __len calls inside loop body, got ${lenCalls}`)
  }
})

// Golden size tests
// Snapshot WASM byte count for representative shapes. Catches accidental stdlib
// or feature-gate regressions. On improvement, update the baseline; the printed
// "actual N" makes drift visible.
//
// Tolerance is ±5% rounded to nearest 10 bytes (min 20). Tight enough to catch
// regressions, loose enough to absorb harmless codegen jitter.
// Pin optimize:2 — golden bytes are level-2 baselines; matrix runs at other
// levels should not shake them.
const golden = (name, src, expected) => test(`golden size: ${name}`, () => {
  if (onWasi()) return  // wasi: size pin
  if (onKernel()) return  // kernel: bytes path is unoptimized (no watOptimize); size pins assume level-2 output
  const wasm = compile(src, { optimize: 2 })
  const actual = wasm.byteLength
  const tol = Math.max(20, Math.round(expected * 0.05 / 10) * 10)
  ok(Math.abs(actual - expected) <= tol,
    `${name}: expected ${expected}±${tol} bytes, got ${actual}`)
})

// Numeric-compatible fields stay in scalar lanes without linking string coercion.
golden('known-shape object', 'export let f = (x) => { let p = { x: x, y: x * 2, z: x + 1 }; return p.x + p.y + p.z }', 55)
// A proven dictionary writes its own table; computed keys still coerce at runtime.
// The two-digit integer writer (`__itoa_sn`, the number-to-string of the computed key)
// and the 4 KiB block colouring in `__alloc`: 11007 -> 11149. Number::toString's exact
// short-decimal path (`__ftoa_short`), Ryū's three products in one (`__ryu_mulshift3`)
// and its four-digit removal: 11407 (as measured at a9fd0e1a0) -> 11991.
// A test the one before it decides is made once (optimize/settled-tests.js), and of the table's two probes in
// the store the second goes with it: 11690 -> 11116.
golden('unknown/dynamic object', 'export let f = (k) => { let p = {}; p[k] = 1; p.b = 2; return p[k] + p.b }', 11116)
// Parsing and formatting now share the power generator and unsigned product.
// Keep this closure/string-dispatch fixture's behavior beside its tighter size pin.
const parserFixture = `export let f = (s) => {
  let i = 0, n = s.length
  let peek = () => i < n ? s[i] : ''
  let next = () => { let c = peek(); i++; return c }
  let isDigit = (c) => c >= '0' && c <= '9'
  let total = 0
  while (i < n) { let c = next(); if (isDigit(c)) total = total * 10 + (c.charCodeAt(0) - 48) }
  return total
}`
// The Map hash's inlined string arm (layout-kinds.js mapHashStringArm) adds its
// packed-string mix and cell load to every copy watr inlines: 13234 -> 13907.
// The scan loop runs in a specialized copy, the loop as written beside it
// (optimize/specialize.js): 14343 -> 14721.
// Each pass of the scan loop gives back what it allocated, by the escape flag
// and the walk from its log (iterationRelease): 15233 -> 16876.
// The two-digit integer writer and the 4 KiB block colouring: 16876 -> 17029.
// No frame or export sets the outermost mark, so link exports no setter and
// the escape tests against it fold away: 17124 -> 15567.
// The runtime work since, inside the band: 15567 -> 16336.
// A function that holds a closure in a local no longer declines its loops' compaction
// (compile/active-function.js publishLoopRewinds: the local is a root by the table index
// emission minted for it), so the scan loop compacts what it keeps as a loop of any other
// function does, and the module links the kernel: 16336 -> 22207.
// `peek` splices into `next` and `next` into the loop (plan/inline.js spliceLambdas):
// no closure is left, and `s[i]` on the unknown `s`, read in f itself, links the
// tagged typed-array index and the BigInt compare beside the string's: 23229 (as
// measured at 3b77af761) -> 24744, the scan about 7 times faster on an M4.
// Its loops release their rounds by a state of their own (module/core/reach.js registerLoops): their kernels
// and the walk from the log, which the link had dropped, stay in the module: 24744 -> 27270.
golden('closure-heavy parser', parserFixture, 27270)
test('closure-heavy parser: behavior behind the size pin', () => {
  const { f } = jz(parserFixture).exports
  for (const [input, expected] of [['', 0], ['0', 0], ['123', 123], ['x12-y3', 123], ['😀१२3', 3]])
    is(f(input), expected, JSON.stringify(input))
})
// Baseline 985→1062 included the old prepare-time bound snapshot. Bound
// hoisting now uses immutable receiver kinds or IR memory-effect proofs.
// 1062→873: guardRefine (watr/optimize) folds NaN-box tag reads under the
// dominating `tag==K` guard, so the generic helpers inlineOnce splices into
// `new Float64Array(x)`'s ARRAY arm drop their impossible tag-dispatch arms
// (typed/hash/set/map branches of the inlined __len, the __typed_shift call).
// 873→930: i64 boundary carrier. `arr` is a boxed (NaN-box) param, so the export thunk now
// takes it as i64 (Safari NaN-canonicalization dodge) and a `jz:i64exp` custom section records
// the carrier map for interop.js. Custom-section metadata + the i64 param signature — zero
// runtime cost (sections aren't executed); the numeric result still rides plain f64.
// 1725→1938: the sum's products are taken two at a time, its adds in the loop's own order.
// 1111→1466: TypedArray(typedArray) COPY semantics (c8c75d2) — `new Float64Array(arr)`
// on a boundary-unknown arg now carries the 3-way source dispatch (ARRAY→from,
// TYPED→element-converting copy loop, else→size alloc). JS-correct construction;
// the copy arm is the cost of not aliasing the source storage.
// 1581→1725: the element heads (layout.js numTypedWat) open `__typed_idx`, `__len` and
// the element stores beside their whole bodies, now tails (the size tier keeps one body).
// 1719→1898: what the host hands over is a count, a list or a typed array, or the constructor
// throws; an element of a list is a number, a boolean, null or undefined, or it throws (text
// and objects gave NaN).
golden('typed-array loop', `export let f = (arr) => {
  let buf = new Float64Array(arr)
  let s = 0
  for (let i = 0; i < buf.length; i++) s += buf[i] * 2
  return s
}`, 1938)
// 1729→1532: a typed copy already owns its source kind and extent; its dynamic
// element reader needs only aux/view dispatch, not generic Array/missing checks.
// 1545→1645: the array arm converts each element (a nullish or boolean atom to
// its number, any other box NaN) instead of copying the box into the Float64Array.
// 1466→1545: the boundary copy's element dispatch inlines at level 2 (+65), and the
// frame rewind saves and restores the heap pointer around the Float64Array copy (+14).
// 930→1111: watr-HEAD codegen era (pre-dates every session-7 jz commit — measured 1113 at
// a7c2eb3 with the same linked watr; timing caps green).

test('codegen: a remainder of two words by a divisor that may be zero is the hardware remainder behind a test', () => {
  if (belowOpt(2)) return
  // `c % gw` of a queue's cell by a grid width: two faithful i32 views whose
  // divisor no interval excludes from zero ran the fmod helper per pop; it is
  // `i32.rem_s` under `gw === 0 ? NaN : …`, the dividend's sign kept for an
  // exact zero (`-6 % 3` is -0).
  const src = `export let rem = (a, b) => { let x = a | 0, y = b | 0; return x % y }
    export let left = (a, b) => { let x = a | 0, y = b | 0; return (x % y) > 0 ? 1 : 0 }`
  const w = compile(src, { optimize: 'speed', wat: true })
  ok(/i32\.rem_s/.test(funcWat(w, 'rem')) && !/call \$__rem/.test(funcWat(w, 'rem')), 'the hardware remainder, no fmod call')
  const m = jz(src, { optimize: 'speed' }).exports, host = oracle(src)
  for (const a of [0, 1, -1, 7, -7, 2147483647, -2147483648, 5.5, NaN, Infinity, -0])
    for (const b of [0, 1, -1, 3, -3, 7, 2147483647, -2147483648, NaN, 0.5, -0]) {
      ok(Object.is(m.rem(a, b), host.rem(a, b)), `${a} % ${b}: ${m.rem(a, b)} vs ${host.rem(a, b)}`)
      is(m.left(a, b), host.left(a, b), `(${a} % ${b}) > 0`)
    }
})

test('codegen: a word of the copy the typed-bounds guard proves in range keeps its arithmetic narrow', () => {
  if (belowOpt(2)) return
  // dithering's relief: `i = py * W + qx` is a word of the loop copy; the
  // typed-bounds guard proves `hf[i]` in range, so `i` lies in [0, length) and
  // `hf[qx > 0 ? i - 1 : i]` subtracts in i32 (an unknown word needed the
  // difference wide, a wrap test and a select on every read).
  const src = `let W = 0, H = 0, hf, out
    export let resize = (w, h) => { W = w; H = h; hf = new Float64Array(w * h); out = new Float64Array(w * h); let i = 0; while (i < w * h) { hf[i] = (i * 37 % 11) / 11; i++ } return out }
    export let relief = () => {
      let py = 0
      while (py < H) {
        let qx = 0
        while (qx < W) {
          let i = py * W + qx
          let gl = hf[qx > 0 ? i - 1 : i], gr = hf[qx < W - 1 ? i + 1 : i]
          let gu = hf[py > 0 ? i - W : i], gd = hf[py < H - 1 ? i + W : i]
          out[i] = (gr - gl) * 0.5 + (gd - gu) * 0.5
          qx++
        }
        py++
      }
    }`
  // (the fast nest comes first; its inner copy is the loop that subtracts in i32)
  const tree = parseWat(funcWat(compile(src, { optimize: 'speed', wat: true }), 'relief'))
  const loops = (n, out = []) => { if (Array.isArray(n)) { if (n[0] === 'loop') out.push(n); for (const c of n) loops(c, out) } return out }
  const nest = loops(tree)[0], inner = loops(nest).slice(1).map(l => printWat(l))
  ok(inner.some(t => /i32\.sub/.test(t) && !/i64\.sub/.test(t) && !/i64\.eq\b/.test(t)), 'an inner copy subtracts in i32: no wide difference, no wrap test')
  const m = jz(src, { optimize: 'speed' }).exports, host = oracle(src)
  for (const [ww, hh] of [[5, 4], [1, 1], [2, 3], [3.5, 2], [0, 2]]) {
    const got = m.resize(ww, hh), want = host.resize(ww, hh)
    m.relief(); host.relief()
    is(Array.from(got), Array.from(want), `${ww}×${hh}`)
  }
})
