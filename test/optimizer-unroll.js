// Loop unrolling (constant counts, recursion, unrollTrips, serial chains, spliced
// kernels) and the scalar replacement of the fixed typed arrays it exposes.
import test from 'tst'
import { almost, is, ok, throws } from 'tst/assert.js'
import { onKernel, levels, belowOpt, ownedLevels } from './_matrix.js'
import parseWat from 'watr/parse'
import encodeWat from 'watr/compile'
import { splitLoopPrivateScratch } from '../src/optimize/licm.js'
import { unrollTrips } from '../src/optimize/unroll-trips.js'
import { unrollRounds } from '../src/optimize/unroll-rounds.js'
import { funcWat, run, oracle, jz, compile } from './util.js'
import { parse, loopCount, count, walk } from '../scripts/wat-probe.mjs'
import { findFunc } from './_optimizer.js'

test('a recursion that folds its own answers starts each level from its own value, zero or one', () => {
  const src = `
    const cnt = (n) => { if (!Array.isArray(n)) return 1; let s = 1; for (let i = 0; i < n.length; i++) s += cnt(n[i]); return s }
    const sum = (n) => { if (!Array.isArray(n)) return n; let s = 0; for (let i = 0; i < n.length; i++) s += sum(n[i]); return s }
    export let f = (d) => cnt(['op', ['a', 'b'], ['c', 1], d ? [['x'], 'y'] : 'z'])
    export let g = () => sum([1, [2, 3], [4, [5, 6]]])`
  for (const optimize of levels(false, 2, 3, 'speed')) {
    const { f, g } = jz(src, { optimize }).exports
    is(Number(f(0)), 9, `cnt flat tail optimize:${JSON.stringify(optimize)}`)
    is(Number(f(1)), 12, `cnt nested tail optimize:${JSON.stringify(optimize)}`)
    is(Number(g()), 21, `zero-init acc stays exact optimize:${JSON.stringify(optimize)}`)
  }
})

test('small const-count for-loop unrolls', () => {
  if (belowOpt(2)) return  // loop unrolling is a full-optimization (level 2) transform
  const src = `
    export const main = () => {
      let acc = 0
      for (let s = 0; s < 4; s++) {
        const c = s * 5
        acc += c
      }
      return acc | 0
    }
  `
  const wat = compile(src, { wat: true })
  ok(!/\(loop\b/.test(wat), 'expected small constant loop to unroll')
  const { main } = run(src)
  is(main(), 30)
})

// A counted loop that is a lane kernel (a store at the counter, or one word folded across the
// rounds, over typed elements at the counter alone) stays a loop where the lane lift runs: an
// 8-round loop over Int32Arrays is two i32x4 operations, its copies eight scalar rounds. TTA's
// adaptive filter (decode-tta) ran a tenth slower copied out. Where no lift runs it is copied.
test('a small counted lane kernel stays a loop for the lane lift', () => {
  const src = `const mk = () => ({ qm: new Int32Array(8), dx: new Int32Array(8), dl: new Int32Array(8), e: 0 })
    const filter = (ch, v) => {
      const { qm, dx, dl } = ch
      if (ch.e < 0) for (let i = 0; i < 8; i++) qm[i] -= dx[i]
      else if (ch.e > 0) for (let i = 0; i < 8; i++) qm[i] += dx[i]
      let sum = 1 << 9
      for (let i = 0; i < 8; i++) sum = sum + Math.imul(dl[i], qm[i]) | 0
      dx[v & 7] = (v >> 30) | 1
      dl[(v >> 3) & 7] = v
      ch.e = v
      return v + (sum >> 10) | 0
    }
    export let f = (n) => {
      const ch = mk()
      let h = 0, v = 12345
      for (let r = 0; r < n; r++) { v = (Math.imul(v, 1103515245) + 12345) | 0; h = (h ^ filter(ch, (v >> 16) - 16384)) | 0 }
      return h
    }`
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const ex = run(src, { optimize })
    for (const n of [0, 1, 2, 7, 300]) is(ex.f(n), host.f(n), `f(${n}) at ${optimize}`)
  }
  if (belowOpt(2)) return
  const body = funcWat(compile(src, { wat: true, optimize: 'speed' }), 'f')
  for (const op of ['i32x4.add', 'i32x4.sub', 'i32x4.mul']) ok(body.includes(op), `${op}: the kernel's rounds run on lanes`)
})

test('small const-count for-loop respects optimize:false', () => {
  const wat = compile(`
    export const main = () => {
      let acc = 0
      for (let s = 0; s < 4; s++) acc += s
      return acc | 0
    }
  `, { wat: true, optimize: false })
  ok(/\(loop\b/.test(wat), 'optimize:false should not unroll')
})

test('small const-count for-loop does not unroll with break', () => {
  const wat = compile(`
    export const main = () => {
      let acc = 0
      for (let s = 0; s < 4; s++) {
        if (s === 2) break
        acc += s
      }
      return acc | 0
    }
  `, { wat: true })
  ok(/\(loop\b/.test(wat), 'break requires preserving loop control flow')
})

test('small const-count for-loop keeps outer nested loops compact', () => {
  const src = `
    export const main = () => {
      let acc = 0
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          for (let k = 0; k < 4; k++) acc += r + c + k
        }
      }
      return acc | 0
    }
  `
  // Pin level 2 — opt:3 unrolls aggressively, which this asserts is gated off.
  const wat = compile(src, { wat: true, optimize: 2 })
  ok(/\(loop\b/.test(wat), 'outer nested loops should not fully unroll')
  const { main } = run(src, { optimize: 2 })
  is(main(), 288)
})

test('nested small const-count typed-array loops auto-unroll', () => {
  const wat = compile(`
    export const main = () => {
      const a = new Float64Array(16)
      const b = new Float64Array(16)
      const out = new Float64Array(16)
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          let s = 0
          for (let k = 0; k < 4; k++) s += a[r * 4 + k] * b[k * 4 + c]
          out[r * 4 + c] = s
        }
      }
      return out[15]
    }
  `, { wat: true, optimize: { watr: false } })
  ok(!/\(loop\b/.test(wat), 'known typed-array nested loops should auto-unroll')
})

test('unrolled scalar scratch keeps per-copy SSA and hoists invariant compounds', () => {
  if (belowOpt(3) || onKernel()) return
  // Any small typed-index loop nested in a larger loop has this shape: each
  // unrolled copy defines scalar scratch from invariant table entries, then a
  // varying expression consumes it.
  const src = `
    const kernel = (out, x, y, rr, n) => {
      for (let p = 0; p < n; p++) {
        let sum = 0.0
        for (let s = 0; s < 2; s++) {
          const ox = -x[s], oy = -y[s]
          const c = ox * ox + oy * oy - rr[s] * rr[s]
          const b = ox * p + oy
          sum += b * b - c
        }
        out[p] = sum
      }
    }
    export let main = (n) => {
      const out = new Float64Array(64), x = new Float64Array(2)
      const y = new Float64Array(2), rr = new Float64Array(2)
      x[0] = 1.25; x[1] = 2.5; y[0] = 3.5; y[1] = 4.75
      rr[0] = 0.5; rr[1] = 0.75
      kernel(out, x, y, rr, n)
      return out[(n - 1) & 63]
    }`
  const opts = { level: 'speed', watr: false, sourceInline: false, versionTypedBounds: false }
  const onTree = parse(src, { ...opts, splitScratch: true })
  const offTree = parse(src, { ...opts, splitScratch: false })
  const muls = tree => loopCount(findFunc(tree, '$kernel'), n => n[0] === 'f64.mul')
  ok(muls(onTree) < muls(offTree), 'invariant per-copy products leave the outer loop')

  const on = jz(src, { optimize: { ...opts, splitScratch: true } }).exports.main
  const off = jz(src, { optimize: { ...opts, splitScratch: false } }).exports.main
  for (const n of [0, 1, 7, 64]) is(on(n), off(n), `SSA-LICM on===off at n=${n}`)
})

test('a small typed-index loop unrolls around a closure that writes a binding of its body', () => {
  if (onKernel()) return
  // The unroller names each copy's block-scoped bindings anew so the per-copy
  // scratch stays single-def (splitScratch).
  const src = `
    class Ctx {
      #ls
      constructor() { this.#ls = [] }
      on(f) { this.#ls.push(f) }
      make() { const buf = { len: 4, data: new Float64Array(4) }; for (let i = 0; i < 4; i++) buf.data[i] = i * 0.5; return buf }
      go() { const buf = this.make(); const ls = this.#ls; for (let i = 0; i < ls.length; i++) ls[i]({ buf }) }
    }
    const render = () => {
      const ctx = new Ctx()
      let out = null
      ctx.on((e) => { out = e.buf })
      ctx.go()
      return out
    }
    const sum = (b) => { let h = 0; for (let i = 0; i < b.len; i++) h += b.data[i]; return h }
    const run = () => {
      let out
      const samples = new Float64Array(3)
      for (let i = 0; i < 3; i++) { out = render(); samples[i] = i }
      return sum(out) + samples[2]
    }
    export let main = () => run()`
  is(jz(src, { optimize: { level: 'speed' } }).exports.main(), 5, 'the copy reads what the closure wrote')
})

test('unrolled scalar scratch includes lowered temporaries without changing their lifetime', () => {
  if (onKernel()) return
  const scratch = '$\uE000ul0'
  const cases = [
    ['invariant', '(local.set $tmp (i32.add (local.get $x) (i32.const 1)))', '', true],
    ['loop-carried', '(local.set $tmp (i32.add (local.get $tmp) (local.get $x)))', '', false],
    ['conditional', '(if (i32.eqz (local.get $i)) (then (local.set $tmp (local.get $x))))', '', false],
    ['live after loop', '(local.set $tmp (local.get $x))', '(local.get $tmp)', false],
    ['may trap', '(local.set $tmp (i32.div_s (i32.const 12) (local.get $x)))', '', false],
    // (the flat form a multi-value result unpacks into: the value is pushed before the set)
    ['flat set', '(local.get $x) (local.set $tmp)', '', false]
  ]
  for (const [name, init, afterLoop, moves] of cases) {
    const source = `(module (func $f (export "f") (param $n i32) (param $x i32) (result i32)
      (local $i i32) (local $tmp i32) (local ${scratch} i32) (local $out i32)
      (block $done (loop $loop
        (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
        ${init}
        (local.set ${scratch} (i32.mul (local.get $tmp) (local.get $tmp)))
        (local.set $out (i32.add (local.get $out) (local.get ${scratch})))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)))
      ${afterLoop ? `(i32.add (local.get $out) ${afterLoop})` : '(local.get $out)'}))`
    const ast = parseWat(source), fn = findFunc(ast, '$f')
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ast))).exports.f
    splitLoopPrivateScratch(fn)
    is(loopCount(fn, n => n[0] === 'i32.mul'), moves ? 0 : 1, name)
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ast))).exports.f
    // Repeated and changing calls, including a zero-work call whose unused
    // division would trap if it were moved outside the loop.
    for (const [n, x] of [[0, 0], [1, 3], [1, 3], [4, -2], [0, 3], [3, 1]])
      is(after(n, x), before(n, x), `${name}: n=${n}, x=${x}`)
    if (name === 'may trap') throws(() => after(1, 0), WebAssembly.RuntimeError)
  }
})

test('unrolled scalar scratch moves each invariant definition, as SSA would', () => {
  if (onKernel()) return
  // A def moves out of the loop where its value is invariant read at the versions before it,
  // whatever the name's other defs are: an unrolled sum's invariant prefix (`s = 0; s = s +
  // x * x`) moves and the def after a varying one stays. A name defined under a test or in an
  // inner loop, or read after the loop, keeps every def where it is.
  const S = '$ul0'
  const get = n => `(local.get ${n})`, set = (n, v) => `(local.set ${n} ${v})`
  const cases = [
    ['invariant, then varying, then a read', 0, [set(S, `(i32.mul ${get('$x')} ${get('$x')})`), set(S, `(i32.add ${get(S)} ${get('$i')})`),
      set('$out', `(i32.add ${get('$out')} ${get(S)})`)]],
    ['a read between two defs', 1, [set(S, `(i32.mul ${get('$x')} ${get('$x')})`), set('$out', `(i32.add ${get('$out')} ${get(S)})`),
      set(S, `(i32.mul ${get(S)} ${get('$i')})`), set('$out', `(i32.xor ${get('$out')} ${get(S)})`)]],
    ['an invariant def after a varying one', 1, [set(S, `(i32.add ${get('$i')} (i32.const 7))`), set('$out', `(i32.add ${get('$out')} ${get(S)})`),
      set(S, `(i32.mul ${get('$x')} ${get('$x')})`), set('$out', `(i32.add ${get('$out')} ${get(S)})`),
      set(S, `(i32.add ${get(S)} ${get('$i')})`), set(S, `(i32.mul ${get(S)} ${get(S)})`), set('$out', `(i32.xor ${get('$out')} ${get(S)})`)]],
    ['a def under a test', 1, [set(S, `(i32.mul ${get('$x')} ${get('$x')})`), `(if ${get('$i')} (then ${set(S, `(i32.add ${get(S)} (i32.const 1))`)}))`,
      set('$out', `(i32.add ${get('$out')} ${get(S)})`)]],
    ['a def in an inner loop', 1, [set(S, `(i32.mul ${get('$x')} ${get('$x')})`), set('$j', '(i32.const 0)'),
      `(block $in (loop $inner (br_if $in (i32.ge_s ${get('$j')} ${get('$i')})) ${set(S, `(i32.add ${get(S)} ${get('$j')})`)} ${set('$j', `(i32.add ${get('$j')} (i32.const 1))`)} (br $inner)))`,
      set('$out', `(i32.add ${get('$out')} ${get(S)})`)]],
    ['a name read after the loop', 1, [set(S, `(i32.mul ${get('$x')} ${get('$x')})`), set('$out', `(i32.add ${get('$out')} ${get(S)})`)], get(S)],
  ]
  for (const [name, stays, body, afterLoop] of cases) {
    const source = `(module (func $f (export "f") (param $n i32) (param $x i32) (result i32)
      (local $i i32) (local $j i32) (local ${S} i32) (local $out i32)
      (block $done (loop $loop
        (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
        ${body.join('\n        ')}
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $loop)))
      ${afterLoop ? `(i32.add (local.get $out) ${afterLoop})` : '(local.get $out)'}))`
    const ast = parseWat(source), fn = findFunc(ast, '$f')
    const before = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ast))).exports.f
    splitLoopPrivateScratch(fn)
    is(loopCount(fn, n => n[0] === 'i32.mul'), stays, `${name}: ${stays} of its products stay in the loop`)
    const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ast))).exports.f
    for (const [n, x] of [[0, 0], [0, 5], [1, 3], [4, -2], [5, 65537], [3, 1]])
      is(after(n, x), before(n, x), `${name}: n=${n}, x=${x}`)
  }
  // The sum's `0 + x` moves with the add kept: x = -0 gives +0, as before.
  const ast = parseWat(`(module (func $f (export "f") (param $n i32) (param $a f64) (result f64)
    (local $i i32) (local ${S} f64) (local $out f64)
    (local.set $out (f64.const 7))
    (block $done (loop $loop
      (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
      ${set(S, '(f64.const 0)')} ${set(S, `(f64.add ${get(S)} (f64.mul ${get('$a')} (f64.const 2)))`)} ${set('$out', get(S))}
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $loop)))
    (local.get $out)))`), fn = findFunc(ast, '$f')
  splitLoopPrivateScratch(fn)
  is(loopCount(fn, n => n[0] === 'f64.add' || n[0] === 'f64.mul'), 0, 'the invariant sum leaves the loop')
  is(count(fn, n => n[0] === 'f64.add'), 1, 'its add is kept')
  const f = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ast))).exports.f
  for (const [n, a, want] of [[1, -0, 0], [2, -0, 0], [0, -0, 7], [1, -3, -6], [1, NaN, NaN]]) ok(Object.is(f(n, a), want), `0 + (${a} * 2) over ${n} rounds`)
})

test('fixed Float64Array locals scalar-replace static slots', () => {
  const src = `
    export const main = () => {
      const a = new Float64Array(4)
      a[0] = 1.5
      a[1] = a[0] + 2.5
      return a[1] + a.length
    }
  `
  const wat = compile(src, { wat: true, optimize: { watr: false, sourceInline: false } })
  const mainWat = wat.match(/\(func \$main[\s\S]*?^  \)/m)?.[0] || ''
  ok(!/\$__alloc\b/.test(mainWat), 'local fixed Float64Array should not allocate')
  ok(!/f64\.(?:load|store)\b/.test(mainWat), 'local fixed Float64Array slots should stay in locals')
  is(run(src).main(), 8)
})

test('scalar typed stores preserve assignment results and convert compound writes', () => {
  for (const Ctor of ['Float64Array', 'Float32Array', 'Int32Array', 'Uint8Array']) {
    for (const expression of ['a[0]=value', 'a[0]+=value', 'a[0]||=value']) {
      const src = `export function main(mode){let calls=0;const a=new ${Ctor}(1);
        const value=mode===0?'4':mode===1?null:mode===2?undefined:mode===3?-0:mode===4?1.00000001:
          mode===5?4294967297:mode===6?{valueOf(){calls++;return 3}}:{valueOf(){calls++;throw 7}};
        try{const result=(${expression});return[typeof result,result===value,typeof result==='object'?'object':result,a[0],calls]}
        catch(e){return['error',e,a[0],calls]}}`
      const js = oracle(src).main
      for (const optimize of levels(0,1,2,3,'size')) {
        const f = run(src, {optimize}).main
        for (const mode of [0,0,1,2,3,4,5,6,7,0]) is(f(mode),js(mode), `${Ctor} ${expression}, O${optimize}, mode=${mode}`)
      }
    }
  }
  // Discarded compound writes still convert concatenation to the stored number.
  const src = `export function main(mode){const a=new Float64Array(1);const v=mode?'4':2;
    a[0]+=v; a[0]+=v; return[a[0],typeof a[0]]}`
  const js = oracle(src).main
  for (const optimize of levels(0,1,2,3,'size')) {
    const f=run(src,{optimize}).main
    for (const mode of [0,0,1,0,1]) is(f(mode),js(mode), `discarded +=, O${optimize}, mode=${mode}`)
  }
})

test('fixed Float64Array internal params scalar-replace unrolled slots', () => {
  const src = `
    const use = (a, b, out) => {
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          let s = 0
          for (let k = 0; k < 4; k++) s += a[r * 4 + k] * b[k * 4 + c]
          out[r * 4 + c] = s
        }
      }
    }
    export const main = () => {
      const a = new Float64Array(16)
      const b = new Float64Array(16)
      const out = new Float64Array(16)
      a[0] = 2
      b[0] = 3
      use(a, b, out)
      return out[0]
    }
  `
  // (no lanes over the sixteen stores: the slots are counted one by one)
  const wat = compile(src, { wat: true, optimize: { watr: false, sourceInline: false, slp: false } })
  const useWat = wat.match(/\(func \$use[\s\S]*?^  \)/m)?.[0] || ''
  is((useWat.match(/\(loop\b/g) || []).length, 0)
  is((useWat.match(/f64\.load\b/g) || []).length, 32)
  is((useWat.match(/f64\.store\b/g) || []).length, 16)
  ok(/tap\d+_/.test(useWat), 'expected promoted input parameter slots')
  is(run(src).main(), 6)
})

test('fixed Float64Array callsites scalar-replace across exported caller', () => {
  const src = `
    const multiplyMany = (a, b, out, iters) => {
      for (let n = 0; n < iters; n++) {
        for (let r = 0; r < 4; r++) {
          for (let c = 0; c < 4; c++) {
            let s = 0
            for (let k = 0; k < 4; k++) s += a[r * 4 + k] * b[k * 4 + c]
            out[r * 4 + c] = s + n * 0.0000001
          }
        }
        const t = a[0]
        a[0] = out[15]
        a[5] = t + out[10] * 0.000001
        b[0] += out[0] * 0.00000000001
        b[5] -= out[5] * 0.00000000001
      }
    }
    export const main = (iters) => {
      const a = new Float64Array(16)
      const b = new Float64Array(16)
      const out = new Float64Array(16)
      for (let i = 0; i < 16; i++) {
        a[i] = (i + 1) * 0.125
        b[i] = (16 - i) * 0.0625
      }
      multiplyMany(a, b, out, iters | 0)
      return out[0] + out[5] + out[10] + out[15] + a[0] + a[5]
    }
  `
  const refMain = (iters) => {
    const a = new Float64Array(16), b = new Float64Array(16), out = new Float64Array(16)
    for (let i = 0; i < 16; i++) { a[i] = (i + 1) * 0.125; b[i] = (16 - i) * 0.0625 }
    const mm = (iters) => {
      for (let n = 0; n < iters; n++) {
        for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
          let s = 0
          for (let k = 0; k < 4; k++) s += a[r * 4 + k] * b[k * 4 + c]
          out[r * 4 + c] = s + n * 0.0000001
        }
        const t = a[0]; a[0] = out[15]; a[5] = t + out[10] * 0.000001
        b[0] += out[0] * 0.00000000001
        b[5] -= out[5] * 0.00000000001
      }
    }
    mm(iters | 0)
    return out[0] + out[5] + out[10] + out[15] + a[0] + a[5]
  }
  // Inspect jz's sourceInline + cross-function scalar replacement. Run watr's
  // inlining out — otherwise `inlineOnce` reshapes `$main` and confuses the
  // function-boundary regex below.
  const wat = compile(src, { wat: true, optimize: { level: 2, watr: false } })   // (the speed tier's hoist is asked below)
  const mainWat = wat.match(/\(func \$main[\s\S]*?^  \)/m)?.[0] || ''
  ok(!/\(call \$multiplyMany\b/.test(mainWat), 'fixed typed-array callee should inline into exported caller')
  ok(!/\$__alloc\b/.test(mainWat), 'cross-function scalar replacement should remove fixed typed-array allocations')
  ok(!/f64\.(?:load|store)\b/.test(mainWat), 'cross-function scalar replacement should keep mat4 arrays in locals')
  // (dots of numbers held in locals: set into lanes and read out of them they ran 1.4 times longer on an Apple M4)
  ok(!/f64x2\./.test(mainWat), 'sums of locals stay scalar')
  ok(/\(loop\b/.test(mainWat), 'dynamic mat4 loop must remain, not collapse to a closed form')
  const { main } = run(src)
  almost(main(0), refMain(0), 1e-9)
  almost(main(1), refMain(1), 1e-9)
  almost(main(5), refMain(5), 1e-9)

  // At the speed/relaxedFloat tier the OUTER-loop-invariant partial products are hoisted
  // out of the n-loop (rust/LLVM's mat4-prologue trick — only a[0],a[5],b[0],b[5] mutate,
  // so most of each a[r]·b[c] dot is constant across iterations). The reassociation (invariant
  // terms summed first) is ULP-level, so it is gated to speed.
  // (The partials' local is a name of the split after it: the products the n-loop keeps are counted, 23 without the hoist.)
  const speedWat = compile(src, { wat: true, optimize: { level: 'speed', watr: false, coalesceLocals: false } })
  const products = wat => loopCount(findFunc(parseWat(wat), '$main'), n => n[0] === 'f64.mul')
  is(products(speedWat), 9, 'speed tier hoists loop-invariant dot partials out of the n-loop')
  // (a precision trade, not an engine feature: an engine without relaxed SIMD keeps it)
  is(products(compile(src, { wat: true, optimize: { level: 'speed', watr: false, coalesceLocals: false, relaxedSimd: false } })), 9, 'relaxedSimd:false keeps the hoist')
  const speed = run(src, { optimize: 'speed' })
  almost(speed.main(0), refMain(0), 1e-9)
  almost(speed.main(5), refMain(5), 1e-9)
})

test('fixed integer typed-array locals scalar-replace with element coercion', () => {
  const src = `
    export const main = () => {
      const lut = new Int32Array(4)
      for (let i = 0; i < 4; i++) lut[i] = i * 3.7
      const tape = new Uint8Array(3)
      tape[0] = 257
      tape[1] = -1
      tape[2] = lut[3] & 7
      return lut[0] + lut[1] + lut[2] + lut[3] + tape[0] + tape[1] + tape[2]
    }
  `
  const wat = compile(src, { wat: true, optimize: { watr: false, sourceInline: false } })
  const mainWat = wat.match(/\(func \$main[\s\S]*?^  \)/m)?.[0] || ''
  ok(!/\$__alloc\b/.test(mainWat), 'local fixed integer typed arrays should not allocate')
  ok(!/i32\.(?:load|store)\b/.test(mainWat), 'local fixed integer typed-array slots should stay in locals')
  // Truncation matches JS: Int32Array trunc-toward-zero, Uint8Array & 0xFF.
  const ref = (() => {
    const lut = new Int32Array(4); for (let i = 0; i < 4; i++) lut[i] = i * 3.7
    const tape = new Uint8Array(3); tape[0] = 257; tape[1] = -1; tape[2] = lut[3] & 7
    return lut[0] + lut[1] + lut[2] + lut[3] + tape[0] + tape[1] + tape[2]
  })()
  is(run(src).main(), ref)
})

test('escaping integer typed array keeps its allocation (no unsound mirror)', () => {
  const src = `
    const fill = (a) => { for (let i = 0; i < 4; i++) a[i] = i }
    export const main = () => {
      const a = new Int32Array(4)
      fill(a)
      return a[0] + a[1] + a[2] + a[3]
    }
  `
  // (static placement, test/static-locals.js, would make it a static block: the heap path is pinned here)
  const wat = compile(src, { wat: true, optimize: { watr: false, sourceInline: false, staticLocals: false } })
  ok(/\$__alloc_hdr_n\b/.test(wat), 'escaping integer typed array must stay heap-allocated')
  is(run(src).main(), 6)
})

test('nested small const-count for-loop unroll is opt-in', () => {
  const wat = compile(`
    export const main = () => {
      let acc = 0
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          for (let k = 0; k < 4; k++) acc += r + c + k
        }
      }
      return acc | 0
    }
  `, { wat: true, optimize: { watr: false, nestedSmallConstForUnroll: true } })
  ok(!/\(loop\b/.test(wat), 'bounded nested loops should unroll only when explicitly enabled')
})

// An innermost loop of 4 to 16 iterations known at compile time is its body written out once per
// iteration at speed: V8 writes out only loops of fewer than four, and otherwise keeps the exit
// test and the counter's step on every copy.
test('unrollTrips: a loop of 4 to 16 known iterations is written out at speed', () => {
  const src = `export let f = (n) => {
    const src = new Uint8Array(256), out = new Int32Array(256)
    for (let i = 0; i < 256; i++) src[i] = (i * 37 + 11) & 255
    const r = 4
    let t = 0
    for (let x = 0; x < n; x++) {
      let s = 0
      for (let k = -r; k <= r; k++) s += src[(x + k) & 255]
      let w = 0
      for (let k = 0; k < 17; k++) w += src[(x * 3 + k) & 255]
      out[x & 255] = (s / 9) | 0
      t += out[x & 255] + w
    }
    return t
  }`
  const host = oracle(src).f
  for (const optimize of ownedLevels('speed', 2, 'size')) { const f = run(src, { optimize }).f; for (const n of [0, 1, 7, 300]) is(f(n), host(n), `O${optimize} n=${n}`) }
  if (onKernel()) return
  const f = parseWat(compile(src, { wat: true, optimize: 'speed' })).find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$f')
  let loads = 0, loops = 0
  walk(f, n => {
    if (n[0] === 'i32.load8_u') loads++
    if (n[0] === 'loop' && !JSON.stringify(n.slice(2)).includes('"loop"') && JSON.stringify(n).includes('i32.load8_u')) loops++
  })
  ok(loads >= 9, `the nine taps read their bytes in a row (${loads} byte reads)`)
  ok(loops >= 1, 'the loop of seventeen stays a loop')
})

// The loops `unrollTrips` writes out, and the ones it leaves: four to sixteen trips by the wasm
// words' arithmetic, a counter stepped once by a literal and set on the straight path in, no
// other branch to the head, at most 300 instructions written out (LLVM's -O3 full-unroll bar).
// Every start, step and form of index, read back: the words of the copies are the loop's.
test('unrollTrips: the copies read and leave what the trips did', () => {
  const loop = (from, to, by, at) => `{ let s = 0, i = ${from}, j = q + 3; for (; ${by > 0 ? `i < ${to}` : `i > ${to}`}; i += ${by}) { s = (s * 3 + W[${at}] + (B[(i & 63) + q] ^ j)) | 0; D[j] += i * 0.5 + E[${at}]; j += 2 } h = Math.imul(h ^ s, 16777619) + i + j }`
  const loops = []
  for (const at of ['i + 20', 'q + i + 20', '(i + 20) * 3', '40 - i', 'j', 'j - i + 20', 'q * 4 + (i + 20) * 2'])
    for (const [from, to, by] of [[0, 4, 1], [-4, 5, 1], [-7, 9, 3], [0, 16, 1], [15, 0, -1], [6, -6, -2]]) loops.push(loop(from, to, by, at))
  const src = `const W = new Int32Array(256), B = new Uint8Array(256), D = new Float64Array(256), E = new Float32Array(256)
    for (let i = 0; i < 256; i++) { W[i] = Math.imul(i, 0x9E3779B1); B[i] = i * 41; D[i] = i * 0.25; E[i] = i * 0.75 - 9 }
    export let f = (q) => { let h = 7; ${loops.join('\n')} ; let t = 0; for (let i = 0; i < 256; i++) t += D[i] * (i + 1); return h + t }`
  // (a call leaves its sums in the module's arrays: a host of its own for each build)
  for (const optimize of ownedLevels('speed', 2)) { const f = run(src, { optimize }).f, host = oracle(src).f; for (const q of [0, 1, 5, 13]) is(f(q), host(q), `O${optimize} q=${q}`) }
})

// (a round of four left out each statement whose local nobody reads, a module variable's store in it)
test('unroll: a store on the way to a number nobody reads is made', () => {
  const src = (trips, sum) => `let g; const h = (n, b) => { for (let i = 0; i < ${trips}; i++) { ${sum} } }
    export const f = (n) => { const was = String(g); g = undefined; h(n, 2); const one = String(g); h(3, 4); return was + one + String(g) }`
  for (const trips of ['4', '8', 'n']) for (const sum of ['b ^= (g = 0)', 'b += (g = 0.5)', 'b = (g = i) | b', 'g = i; b -= (g = 1)'])
    for (const optimize of ownedLevels('speed', 3)) is(run(src(trips, sum), { optimize }).f(8), oracle(src(trips, sum)).f(8), `${sum}, ${trips} trips, O${optimize}`)
})

test('unrollTrips: which loops it writes out', () => {
  const g = n => ['local.get', n], c = v => ['i32.const', String(v)], set = (n, v) => ['local.set', n, v]
  const step = (n, s) => set(n, ['i32.add', g(n), c(s)])
  const work = set('$s', ['i32.add', g('$s'), ['i32.load8_u', ['i32.add', g('$p'), g('$k')]]])
  const fn = (...body) => ['module', ['func', '$f', ['param', '$p', 'i32'], ['local', '$k', 'i32'], ['local', '$s', 'i32'], ['local', '$n', 'i32'], ...body]]
  const top = (k0, cmp, hi, s = 1, body = [work]) => fn(set('$k', c(k0)), ['block', '$b', ['loop', '$l', ['br_if', '$b', [cmp, g('$k'), c(hi)]], ...body, step('$k', s), ['br', '$l']]])
  const loops = m => JSON.stringify(m).split('"loop"').length - 1
  const reads = m => JSON.stringify(m).split('"i32.load8_u"').length - 1
  const nine = unrollTrips(top(-4, 'i32.gt_s', 4))
  is([loops(nine), reads(nine)], [0, 9], 'k from -4 through 4: nine copies')
  is(loops(unrollTrips(top(0, 'i32.ge_s', 3))), 1, 'three trips: V8 writes those out itself')
  is(loops(unrollTrips(top(0, 'i32.ge_s', 16))), 0, 'sixteen trips')
  is(loops(unrollTrips(top(0, 'i32.ge_s', 17))), 1, 'seventeen trips stay a loop')
  is(loops(unrollTrips(top(0, 'i32.ge_s', 20, 2))), 0, 'a step of two: ten trips')
  is(loops(unrollTrips(top(2147483644, 'i32.lt_s', 0))), 0, 'a counter that wraps: four trips to the negative words')
  is(loops(unrollTrips(top(-4, 'i32.gt_s', 4, 1, Array(6).fill(work)))), 1, 'nine copies of six statements pass 300 instructions')
  is(loops(unrollTrips(top(-4, 'i32.gt_s', 4, 1, [['br_if', '$l', g('$s')], work]))), 1, 'a branch to the head stays')
  is(loops(unrollTrips(top(-4, 'i32.gt_s', 4, 1, [['br_if', '$b', g('$s')], work]))), 1, 'a break stays')
  is(loops(unrollTrips(top(-4, 'i32.gt_s', 4, 1, [['if', g('$s'), ['then', set('$s', c(0))]], work]))), 1, 'a choice in the body stays: its branch would stand in every copy')
  is(loops(unrollTrips(top(-4, 'i32.gt_s', 4, 1, [work, ['if', g('$s'), ['then', set('$k', c(0))]]]))), 1, 'a counter written elsewhere stays')
  is(loops(unrollTrips(fn(['block', '$b', ['loop', '$l', ['br_if', '$b', ['i32.gt_s', g('$p'), c(4)]], work, step('$p', 1), ['br', '$l']]]))), 1, 'a counter from a parameter stays')
  is(loops(unrollTrips(fn(set('$k', c(0)), ['loop', '$o', ['block', '$b', ['loop', '$l', ['br_if', '$b', ['i32.ge_s', g('$k'), c(8)]], work, step('$k', 1), ['br', '$l']]], ['br_if', '$o', g('$s')]]))), 2,
    'a counter set above an enclosing loop stays: another iteration\'s value arrives')
  const counted = ['block', '$b', ['loop', '$l', ['br_if', '$b', ['i32.ge_s', g('$k'), c(8)]], work, step('$k', 1), ['br', '$l']]]
  is(loops(unrollTrips(fn(['if', g('$p'), ['then', set('$k', c(0))], ['else', structuredClone(counted)]]))), 1, 'a counter set in the then arm is unknown in the else arm')
  is(loops(unrollTrips(fn(set('$k', c(0)), ['if', g('$p'), ['then', ['nop']], ['else', structuredClone(counted)]]))), 0, 'one set before the choice reaches either arm')
  // the rotated form, stepped in its test against a bound a local holds, a labelled block in the body
  const rot = unrollTrips(fn(set('$n', ['i32.add', ['i32.sub', c(4), ['local.tee', '$k', c(-4)]], c(1)]), set('$k', c(0)),
    ['block', '$b', ['br_if', '$b', ['i32.ge_s', g('$k'), g('$n')]], ['loop', '$l', ['block', '$x', work],
      ['br_if', '$l', ['i32.lt_s', ['local.tee', '$k', ['i32.add', g('$k'), c(1)]], g('$n')]]]]))
  is([loops(rot), reads(rot)], [0, 9], 'a bottom test against a local bound of nine: nine copies')
  is(new Set(JSON.stringify(rot).match(/\$x_r\d+/g)).size, 9, 'each copy names its block afresh')
  // (the address stands once, ahead of the copies: a copy reads its byte a displacement past it, and steps nothing)
  const offsets = m => (JSON.stringify(m).match(/"i32.load8_u"(?:,"offset=\d+")?/g) || []).map(x => Number(x.match(/=(\d+)/)?.[1] ?? 0))
  is(offsets(rot), [0, 1, 2, 3, 4, 5, 6, 7, 8], 'nine bytes off one pointer')
  is(JSON.stringify(rot).split('"$k"').length - 1, 2 + 2 + 1, 'the counter is read where the pointer is set')
  is(offsets(unrollTrips(top(12, 'i32.lt_s', 0, -3))), [12, 9, 6, 3, 0], 'a loop that counts down reads above its last trip\'s byte')
  // (a callee may throw to a handler that reads the counter, or write a global an address reads)
  const called = unrollTrips(top(0, 'i32.ge_s', 5, 1, [work, ['call', '$g']]))
  is([loops(called), offsets(called), JSON.stringify(called).split('"$k",["i32.add"').length - 1], [0, [0, 0, 0, 0, 0], 5], 'a body that calls steps its counter in each copy')
  const kept = (op, of) => JSON.stringify(unrollTrips(top(0, 'i32.ge_s', 5, 1, [work, set('$n', ['i32.xor', g('$n'), of])]))).split(`"${op}"`).length - 1
  is([kept('call', ['call', '$g']), kept('global.set', ['block', ['result', 'i32'], ['global.set', '$g', g('$k')], c(0)]), kept('i32.mul', ['i32.mul', g('$k'), c(3)])], [5, 5, 0],
    'a number nobody reads is made no more, but where a call or a store makes it')
  const past = (...end) => JSON.stringify(unrollTrips(fn(...top(0, 'i32.ge_s', 5)[1].slice(6), ...end)))
  ok(!past().includes('["i32.const",5]'), 'a counter nothing reads after the loop is not left')
  ok(past(set('$s', g('$k'))).includes('["local.set","$k",["i32.const",5]]'), 'one read after it holds the word the loop left')
  // the counter set in the guard's test (watr sinks a counter's first set into its first read): the
  // way into the loop is the one the guard did not take, past the set
  const guarded = (k0) => fn(set('$n', c(9)), ['block', '$b', ['br_if', '$b', ['i32.ge_s', k0, g('$n')]], ['loop', '$l', work,
    ['br_if', '$l', ['i32.lt_s', ['local.tee', '$k', ['i32.add', g('$k'), c(1)]], g('$n')]]]])
  is(loops(unrollTrips(guarded(['local.tee', '$k', c(0)]))), 0, 'a counter the guard\'s test sets: nine copies')
  is(loops(unrollTrips(guarded(['local.tee', '$k', ['if', ['result', 'i32'], g('$p'), ['then', c(0)], ['else', c(1)]]]))), 1, 'one it sets from a choice stays')
})

test('unroll: flattened bodies re-init their accumulators (zero-init elided only once)', () => {
  // Loop unrolling flattens an outer body's `let s = 0` into one scope, duplicating it. WASM
  // zero-inits locals, so the FIRST is elided — but the 2nd+ are genuine per-iteration
  // resets.
  const { main } = run(`
    export const main = () => {
      const A = new Float64Array(4)
      for (let i = 0; i < 4; i++) A[i] = i + 1
      let h = 0
      for (let i = 0; i < 4; i++) { let s = 0; for (let k = 0; k < 4; k++) s += A[k]; h = (h + (s | 0)) | 0 }
      return h        // 4×(1+2+3+4) = 40; the bug carried s → 10+20+30+40 = 100
    }`)
  is(main(), 40)
  // small dense matmul (the offset-indexed reduce that triggered it) — speed vs scalar oracle
  const mm = (N) => `export const main = () => {
    const N = ${N}, A = new Float64Array(N*N), B = new Float64Array(N*N), C = new Float64Array(N*N)
    for (let i = 0; i < N*N; i++) { A[i] = (i%13)-6; B[i] = ((i*7)%11)-5 }
    for (let i = 0; i < N; i++) { const ai = i*N; for (let j = 0; j < N; j++) { const bj = j*N
      let s = 0; for (let k = 0; k < N; k++) s += A[ai+k]*B[bj+k]; C[i*N+j] = s } }
    let h = 0; for (let i = 0; i < N*N; i++) h = (h + (C[i]|0)) | 0; return h }`
  for (const N of [2, 3, 4])
    is(run(mm(N), { optimize: 'speed' }).main(), run(mm(N), { optimize: false }).main(), `matmul N=${N} bit-exact`)
})

test('unroll: a round declares its zero over what the round before it declared', () => {
  // (no zero of the name had been left out before it, so the store was: `-1,-1,1,2,`)
  const rounds = (body, ahead = '', head = 'let i = 0; i < 4; i++') => `const P = [1, 0.5, -3, 0]
    export let f = (k) => { let s = ''; ${ahead} for (${head}) { ${body} } return s }`
  for (const [name, src] of [
    ['a const', rounds("const c = i - 1; s += c + ','")],
    ['a product', rounds("const c = i * 4; s += c + ','", '', 'let i = -1; i <= 1; i++')],
    ['one that falls', rounds("const c = 2 - i; s += c + ','")],
    ['a let given more later', rounds("let c = i - 1; if (k > i) c += k; s += c + ','")],
    ['a name from outside given anew', rounds("c = i - 1; if (P[c & 3]) s += c + ','; else s += k + ','", 'let c = 5;')],
    ['given anew within a test', rounds("if ((c = i - 1, P[c & 3])) s += c + ','; else s += k + ','", 'let c = 5;')],
    ['a parameter given anew', rounds("k = i - 1; if (P[k & 3]) s += k + ','; else s += q + ','", 'const q = k;')],
    ['two in a try', rounds("try { const c = i - 1; s += c + ',' } finally { const d = 1 - i; s += d + ';' }")],
    ['a loop after another', rounds("const c = i - 1; s += c + ','", "for (let i = 0; i < 3; i++) { const c = i - 2; s += c + ';' }")],
    ['the counter of a while', rounds("const c = i - 1; s += c + ','; i++", 'let i = 0;', '; i < 3;')],
  ]) for (const optimize of levels(0, 2, true, 'size', 3)) is(run(src, { optimize }).f(3), oracle(src).f(3), `${name} at ${optimize}`)
})

test('small strided outer control loop specializes nested typed kernels', () => {
  const src = `const pass=(a,out)=>{for(let shift=0;shift<32;shift+=8){for(let i=0;i<16;i++)out[i]=(a[i]>>>shift)&255}}
    export let f=()=>{const a=new Uint32Array(16),out=new Uint32Array(16);a[0]=0x12345678;pass(a,out);return out[0]}`
  // the arrays' heap path: static placement folds their bases into the byte loads' offsets
  const wat = compile(src, { wat: true, optimize: { level: 'speed', watr: false, staticLocals: false } })
  const pw = wat.split('(func $pass')[1]?.split('(func ')[0] || ''
  ok(!/local\.get \$shift/.test(pw), 'outer induction is fully specialized')
  // each variant fixes its byte: a constant shift, of a word or in lanes, or the byte's own load (narrowByteLoads)
  ok((pw.match(/i32(?:x4)?\.shr_u|i32\.load8_u offset=[123]\b/g) || []).length >= 3, 'four radix/lane variants remain as constant shifts')
  is(run(src, { optimize: 'speed' }).f(), 0x12, 'last specialized pass stays exact')
})

test('serial chains: a byte-wise CRC runs in rounds, values exact', () => {
  // The next address waits on the word just read (`crc = table[(crc ^ buf[i]) & 255] ^ ...`): no lanes take it,
  // and its rounds (optimize/unroll-rounds.js) spare the counter and the test. Values must be exact for trip
  // counts a round divides and for the ones it does not, and a round shows chained lookups under one test.
  const src = `
const mkTable = () => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c | 0
  }
  return t
}
export let crc = (len) => {
  const table = mkTable()
  const buf = new Uint8Array(len)
  for (let i = 0; i < len; i++) buf[i] = (i * 37 + 11) & 0xff
  let c = -1
  for (let i = 0; i < len; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) | 0
}`
  const jsExports = oracle(src)
  for (const optimize of levels(0, 2, 'speed'))
    for (const n of [0, 1, 63, 64])
      is(run(src, { optimize }).crc(n), jsExports.crc(n), `O${optimize} n=${n}: crc exact`)
  const wat = compile(src, { wat: true, optimize: 'speed' })
  const hot = wat.split('(func ').sort((a, b) =>
    (b.match(/i32\.xor/g) || []).length - (a.match(/i32\.xor/g) || []).length)[0] || ''
  const loops = hot.split('(loop')
  const paired = loops.some(l => {
    const seg = l.split('(loop')[0]
    return (seg.match(/i32\.load\b/g) || []).length >= 2 && (seg.match(/i32\.xor/g) || []).length >= 4
  })
  ok(paired, 'a loop body carries chained table lookups')
})

// A loop whose next address waits on the element it just read is written out in rounds with every other counted
// loop, of its code (optimize/unroll-rounds.js), where no name is made after the summary: a rule that paired such a
// body in the source named its second copy's record, string and closure anew, and read them as any value.
test('serial chains: a loop that walks by what it reads runs in rounds, its records and calls as in one trip', () => {
  const src = `class Nd { constructor(next, v) { this.next = next; this.v = v } }
    class Task { constructor(fn, v) { this.fn = fn; this.v = v } }
    const N = 64, nodes = [], tasks = [], names = []
    export const init = () => {
      const one = (t) => t.v + 1, two = (t) => t.v * 2
      for (let i = 0; i < N; i++) { nodes.push(new Nd((i * 37 + 11) & (N - 1), i & 255)); tasks.push(new Task(i % 3 ? one : two, i)); names.push('k' + (i % 7)) }
    }
    export const walk = (n) => { let cur = 0, acc = 0; for (let i = 0; i < n; i++) { const nd = nodes[cur]; cur = nd.next; acc += nd.v } return acc }
    export const drawn = (n, seed) => { let acc = 0, s = seed; for (let i = 0; i < n; i++) { s = (s * 69069 + 12345) >>> 0; const t = tasks[(s >>> 16) & (N - 1)]; acc += t.fn(t) } return acc }
    export const named = (n) => { let cur = 0, acc = 0; for (let i = 0; i < n; i++) { const k = names[cur]; cur = (cur * 5 + k.length + i) & (N - 1); acc += k.charCodeAt(1) } return acc }
    export const hash = (n) => { let h = 7; const t = new Int32Array(64); for (let i = 0; i < 64; i++) t[i] = i * 2654435 | 0; for (let i = 0; i < n; i++) { const k = (h ^ i) & 63; h = t[k] ^ (h >>> 3) } return h }`
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const m = run(src, { optimize }), want = oracle(src)
    m.init(); want.init()
    for (const n of [0, 1, 2, 7, 64, 301]) {
      is(m.walk(n), want.walk(n), `walk(${n}) at ${optimize}`)
      is(m.named(n), want.named(n), `named(${n}) at ${optimize}`)
      is(m.hash(n), want.hash(n), `hash(${n}) at ${optimize}`)
      for (const seed of [1, 12345, 4000000000]) is(m.drawn(n, seed), want.drawn(n, seed), `drawn(${n}, ${seed}) at ${optimize}`)
    }
  }
  if (belowOpt(2)) return
  const body = (wat, name) => { const at = wat.indexOf(`(func $${name}`), end = wat.indexOf('\n  (func ', at + 5); return wat.slice(at, end < 0 ? undefined : end) }
  const on = String(compile(src, { wat: true, optimize: 'speed' })), off = String(compile(src, { wat: true, optimize: { level: 'speed', unrollRounds: false } }))
  const loops = (text) => text.split('(loop ').length - 1
  ok(loops(body(on, 'hash')) > loops(body(off, 'hash')), 'hash runs in rounds')
  for (const name of ['walk', 'drawn']) ok(!/__add_slow|__str_concat|__dyn_get|__ext_call/.test(body(on, name)), `${name}: no dynamic read, call or addition`)
})

test('an unrolled strided kernel spliced through a closure takes its canonical counted form', () => {
  // stdlib's ddot shape (an offset helper, a remainder loop, a main loop
  // unrolled by a module constant) spliced into a closure that is itself
  // spliced: the fresh names are summarized before the counted-loop rewrite
  // reads them, so the main loop rerolls and its reduction vectorizes.
  if (onKernel()) return
  const src = `function offset(N, stride) {
      if (stride > 0) return 0
      return (1 - N) * stride
    }
    var M = 5
    function dot(N, x, sx, ox, y, sy, oy) {
      var s = 0, ix = ox, iy = oy, m, i
      if (N <= 0) return s
      if (sx === 1 && sy === 1) {
        m = N % M
        if (m > 0) for (i = 0; i < m; i++) { s += x[ix] * y[iy]; ix += 1; iy += 1 }
        if (N < M) return s
        for (i = m; i < N; i += M) { s += x[ix] * y[iy] + x[ix + 1] * y[iy + 1] + x[ix + 2] * y[iy + 2] + x[ix + 3] * y[iy + 3] + x[ix + 4] * y[iy + 4]; ix += M; iy += M }
        return s
      }
      for (i = 0; i < N; i++) { s += x[ix] * y[iy]; ix += sx; iy += sy }
      return s
    }
    function dot2(N, x, sx, y, sy) {
      if (N <= 0) return 0
      return dot(N, x, sx, offset(N, sx), y, sy, offset(N, sy))
    }
    export let main = (n) => {
      const x = new Float64Array(n), y = new Float64Array(n)
      for (let i = 0; i < n; i++) { x[i] = i % 7; y[i] = (n - i) % 5 }
      const out = new Float64Array(64)
      const sweep = () => { for (let i = 0; i < 64; i++) out[i] = dot2(n - (i & 7), x, 1, y, 1) }
      sweep(); sweep()
      let t = 0
      for (let i = 0; i < 64; i++) t += out[i]
      return t
    }`
  const wat = compile(src, { wat: true, optimize: { level: 'speed' } })
  ok((wat.match(/\(loop \$__simd_loop/g) || []).length >= 2, 'the main loops vectorize, not only a remainder loop')
  is(jz(src, { optimize: { level: 'speed' } }).exports.main(1000), oracle(src).main(1000))
})

test('an unrolled float sum keeps its grouping where floats are JavaScript\'s', () => {
  // `s += t0 + t1 + t2 + t3 + t4` rolled to `s += t` adds `(s + t0) + t1`… where the source
  // added `s + ((((t0 + t1) + t2) + t3) + t4)`: another rounding, the lanes' reordering alone
  // (relaxedFloat). Rolled at level 2, stdlib's ddot answered other than JavaScript.
  if (onKernel()) return
  const src = `var M = 5
    function dot(N, x, y) {
      var s = 0, ix = 0, iy = 0, m = N % M, i
      for (i = 0; i < m; i++) { s += x[ix] * y[iy]; ix += 1; iy += 1 }
      for (i = m; i < N; i += M) { s += x[ix] * y[iy] + x[ix + 1] * y[iy + 1] + x[ix + 2] * y[iy + 2] + x[ix + 3] * y[iy + 3] + x[ix + 4] * y[iy + 4]; ix += M; iy += M }
      return s
    }
    export let main = (n) => {
      const x = new Float64Array(n), y = new Float64Array(n)
      for (let i = 0; i < n; i++) { x[i] = (i * 0.37) % 7.3 - 3.1; y[i] = 1 / (i + 1.5) - (i % 11) * 0.013 }
      return dot(n, x, y)
    }`
  const host = oracle(src)
  for (const optimize of ownedLevels(2, { level: 'speed', relaxedFloat: false })) {
    const m = jz(src, { optimize }).exports
    for (const n of [7, 20, 1000, 1023]) is(m.main(n), host.main(n), `${JSON.stringify(optimize)}: main(${n}) bit for bit`)
  }
})

test('a neighborhood walk over literals unrolls like a count from zero', () => {
  // `for (g = -1; g <= 1; g++)` (a 3×3 stencil, a cell's neighbors) counts
  // three trips: each copy reads its literal, negative or not, and the loop
  // and its counter are gone.
  if (onKernel()) return
  const src = `export let f = (a, i) => { let s = 0; for (let g = -1; g <= 1; g++) s += a[(i + g) & 7] * g; return s }`
  const wat = funcWat(compile(src, { wat: true, optimize: { level: 'speed' } }), 'f')
  ok(!/\(loop/.test(wat), 'the walk unrolls')
  const a = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8])
  for (const level of ownedLevels(0, 2, 'speed')) is(jz(src, { optimize: { level } }).exports.f(a, 3), 2, `O${level}`)
})

// `unrollRounds` (optimize/unroll-rounds.js): a bottom-test loop counting to a bound its entry
// knows runs in rounds of ROUND under one test, the loop as written after them. Each form is run
// against the loop as written from every start and bound of a grid whose trips stay small, the
// words' ends among them.
test('unrollRounds: a loop in rounds answers as the loop written', () => {
  const g = n => ['local.get', n], c = v => ['i32.const', String(v)], set = (n, v) => ['local.set', n, v]
  const step = (n, s) => set(n, ['i32.add', g(n), c(s)])
  const byte = (addr) => ['i32.load8_u', addr], masked = (n) => ['i32.and', g(n), c(1023)]
  const sum = (v) => set('$s', ['i32.add', ['i32.mul', g('$s'), c(31)], v])
  const fn = (...body) => ['module', ['memory', ['export', '"m"'], 1], ['global', '$hit', ['export', '"hit"'], ['mut', 'i32'], c(0)],
    ['func', '$f', ['export', '"f"'], ['param', '$k', 'i32'], ['param', '$n', 'i32'], ['result', 'i32'], ['local', '$s', 'i32'], ['local', '$p', 'i32'], ['local', '$q', 'i32'],
      set('$q', c(4096)), ...body, ['i32.add', ['i32.add', ['i32.mul', g('$s'), c(7)], g('$k')], ['i32.add', g('$p'), ['i32.load', c(4096)]]]]]
  const tee = (rel, s, n = g('$n')) => ['br_if', '$l', [rel, ['local.tee', '$k', ['i32.add', g('$k'), c(s)]], n]]
  const FORMS = {
    // [the module, the step, the relation, the bound (null: the parameter)]
    'a pointer beside the counter': [fn(['loop', '$l', sum(byte(g('$p'))), step('$p', 3), tee('i32.lt_s', 1)]), 1, 'i32.lt_s', null],
    'the counter read in the body': [fn(['loop', '$l', sum(['i32.xor', g('$k'), byte(masked('$k'))]), tee('i32.lt_s', 1)]), 1, 'i32.lt_s', null],
    'a step of three': [fn(['loop', '$l', sum(byte(masked('$k'))), step('$p', 1), tee('i32.lt_s', 3)]), 3, 'i32.lt_s', null],
    'an unsigned test': [fn(['loop', '$l', sum(byte(masked('$k'))), step('$p', 2), tee('i32.lt_u', 1)]), 1, 'i32.lt_u', null],
    'an unsigned test by five': [fn(['loop', '$l', sum(g('$k')), tee('i32.lt_u', 5)]), 5, 'i32.lt_u', null],
    'the counter stepped by a statement': [fn(['loop', '$l', sum(byte(masked('$k'))), step('$k', 1), ['br_if', '$l', ['i32.lt_s', g('$k'), g('$n')]]]), 1, 'i32.lt_s', null],
    'a literal bound': [fn(['loop', '$l', sum(byte(g('$p'))), step('$p', 1), tee('i32.lt_s', 1, c(37))]), 1, 'i32.lt_s', 37],
    'a pointer read after its step': [fn(['loop', '$l', step('$p', 3), sum(byte(g('$p'))), tee('i32.lt_s', 1)]), 1, 'i32.lt_s', null],
    'a store through a stepped pointer': [fn(['loop', '$l', ['i32.store8', 'offset=2', g('$q'), g('$k')], sum(byte(g('$q'))), step('$q', 1), tee('i32.lt_s', 1)]), 1, 'i32.lt_s', null],
    'a pointer stepped down': [fn(set('$p', c(40000)), ['loop', '$l', sum(byte(g('$p'))), step('$p', -2), tee('i32.lt_s', 1)]), 1, 'i32.lt_s', null],
    // a counter stepped down: past its bound, to it, unsigned, by a subtraction, by its own statement, to a literal
    'a counter stepped down': [fn(['loop', '$l', sum(['i32.xor', g('$k'), byte(masked('$k'))]), step('$p', 3), tee('i32.gt_s', -1)]), -1, 'i32.gt_s', null],
    'down to its bound': [fn(['loop', '$l', sum(byte(masked('$k'))), step('$p', 1), tee('i32.ge_s', -1)]), -1, 'i32.ge_s', null],
    'down by three, unsigned': [fn(['loop', '$l', sum(g('$k')), tee('i32.gt_u', -3)]), -3, 'i32.gt_u', null],
    'down by two to its bound, unsigned': [fn(['loop', '$l', sum(byte(masked('$k'))), tee('i32.ge_u', -2)]), -2, 'i32.ge_u', null],
    'down by a subtraction': [fn(['loop', '$l', sum(byte(masked('$k'))), ['br_if', '$l', ['i32.ge_s', ['local.tee', '$k', ['i32.sub', g('$k'), c(1)]], g('$n')]]]), -1, 'i32.ge_s', null],
    'down by a statement': [fn(['loop', '$l', sum(byte(masked('$k'))), step('$k', -2), ['br_if', '$l', ['i32.gt_s', g('$k'), g('$n')]]]), -2, 'i32.gt_s', null],
    'down to zero': [fn(['loop', '$l', sum(byte(masked('$k'))), step('$p', 1), tee('i32.ge_s', -1, c(0))]), -1, 'i32.ge_s', 0],
    'down with a pointer beside it': [fn(set('$p', c(40000)), ['loop', '$l', sum(byte(g('$p'))), ['i32.store8', 'offset=1', g('$q'), g('$k')], step('$p', -2), step('$q', -1), tee('i32.gt_s', -1)]), -1, 'i32.gt_s', null],
    'a block in the body': [fn(['loop', '$l', ['block', '$x', sum(byte(g('$p')))], step('$p', 3), tee('i32.lt_s', 1)]), 1, 'i32.lt_s', null],
    // a counter that stops where it meets the bound: up, by four, down, by a statement, tested at the top
    'up to the bound it meets': [fn(['loop', '$l', sum(['i32.xor', g('$k'), byte(masked('$k'))]), step('$p', 3), tee('i32.ne', 1)]), 1, 'i32.ne', null],
    'by four to the bound it meets': [fn(['loop', '$l', sum(byte(masked('$k'))), tee('i32.ne', 4)]), 4, 'i32.ne', null],
    'down to the bound it meets': [fn(['loop', '$l', sum(byte(masked('$k'))), step('$p', 1), tee('i32.ne', -1)]), -1, 'i32.ne', null],
    'by a statement to a literal it meets': [fn(['loop', '$l', sum(byte(masked('$k'))), step('$k', 1), ['br_if', '$l', ['i32.ne', g('$k'), c(100)]]]), 1, 'i32.ne', 100],
    'a top test of the bound it meets': [fn(['block', '$b', ['loop', '$l', ['br_if', '$b', ['i32.eq', g('$k'), g('$n')]], sum(byte(masked('$k'))), step('$k', 1), ['br', '$l']]]), 1, 'i32.ne', null],
    'a pointer stepped twice': [fn(['loop', '$l', sum(byte(g('$p'))), step('$p', 1), step('$p', 2), tee('i32.lt_s', 1)]), 1, 'i32.lt_s', null],
    'two pointers and a store': [fn(['loop', '$l', ['i32.store8', g('$q'), ['i32.add', byte(g('$p')), g('$k')]], sum(byte(['i32.add', g('$q'), c(0)])), step('$p', 5), step('$q', 1), tee('i32.lt_u', 2)]), 2, 'i32.lt_u', null],
    // the step in a copy the trip took, the test teeing the counter back from it: read past the loop, by the test alone, down
    'the step in a copy read past the loop': [fn(['loop', '$l', sum(['i32.xor', ['local.tee', '$p', ['i32.add', g('$k'), c(1)]], byte(masked('$k'))]), ['br_if', '$l', ['i32.lt_s', ['local.tee', '$k', g('$p')], g('$n')]]]), 1, 'i32.lt_s', null],
    'the step in a copy the test alone reads': [fn(['loop', '$l', sum(['i32.xor', ['local.tee', '$q', ['i32.add', g('$k'), c(1)]], byte(masked('$k'))]), ['br_if', '$l', ['i32.lt_s', ['local.tee', '$k', g('$q')], g('$n')]]]), 1, 'i32.lt_s', null],
    'a copy stepped down by three': [fn(['loop', '$l', sum(['i32.xor', ['local.tee', '$q', ['i32.sub', g('$k'), c(3)]], byte(masked('$k'))]), ['br_if', '$l', ['i32.gt_s', ['local.tee', '$k', g('$q')], g('$n')]]]), -3, 'i32.gt_s', null],
  }
  const WORDS = [0, 1, 2, 3, 4, 5, 7, 8, 9, 100, 1000, -1, -2, -5, -1000, 2147483647, 2147483646, 2147483640, -2147483648, -2147483647, -2147483640]
  // the trips the loop as written makes, as the words wrap (null past 3,000)
  const HOLDS = { 'i32.lt_s': (k, n) => k < n, 'i32.lt_u': (k, n) => (k >>> 0) < (n >>> 0), 'i32.gt_s': (k, n) => k > n, 'i32.gt_u': (k, n) => (k >>> 0) > (n >>> 0),
    'i32.ge_s': (k, n) => k >= n, 'i32.ge_u': (k, n) => (k >>> 0) >= (n >>> 0), 'i32.ne': (k, n) => k !== n }
  const trips = (k, n, s, rel) => { for (let t = 1; t <= 3000; t++) { k = (k + s) | 0; if (!HOLDS[rel](k, n)) return t } return null }
  const inst = (m) => { const e = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports; const f = (k, n) => { const bytes = new Uint8Array(e.m.buffer); for (let i = 0; i < 65536; i++) bytes[i] = (i * 37 + 11) & 255; e.hit.value = 0; return e.f(k, n) }; f.entered = () => e.hit.value === 1; return f }
  // (a round raises the flag: the test sees the rounds entered, not only that their answer is the loop's)
  const flagged = (m) => { walk(m, n => { if (n[0] === 'loop' && String(n[1]).startsWith('$__round')) n.splice(2, 0, ['global.set', '$hit', c(1)]) }); return m }
  const small = (v) => v >= 0 && v <= 1000
  for (const [name, [mod, s, rel, lit]] of Object.entries(FORMS)) {
    const written = inst(structuredClone(mod)), rounds = structuredClone(mod)
    unrollRounds(rounds)
    ok(JSON.stringify(rounds).includes('$__round'), `${name}: in rounds`)
    const f = inst(flagged(rounds))
    let ran = 0, whole = 0, entered = 0
    for (const k of WORDS) for (const n of lit == null ? WORDS : [lit]) {
      const t = trips(k, lit ?? n, s, rel)
      if (t == null) continue
      ran++
      if (t >= 4) whole++
      is(f(k, n), written(k, n), `${name}: from ${k} to ${lit ?? n}, ${t} trips`)
      // away from the words' ends the rounds are entered exactly where four trips are left
      if (small(k) && small(lit ?? n)) { is(f.entered(), t >= 4, `${name}: from ${k} to ${lit ?? n}, ${t} trips: the rounds entered`); if (t >= 4) entered++ }
    }
    ok(ran > 10 && whole > 3 && entered > 2, `${name}: ${ran} pairs ran, ${whole} of a round or more, ${entered} of them seen entered`)
  }
})

// A round reads its arrays off pointers (`pointersOf`): an address that moves a constant number of
// bytes a trip, whatever it is made of. Each form against the loop as written, and the pointers a
// round declares for it.
test('unrollRounds: a round reads its arrays off pointers', () => {
  const g = n => ['local.get', n], c = v => ['i32.const', String(v)], set = (n, v) => ['local.set', n, v]
  const add = (a, b) => ['i32.add', a, b], shl = (a, k) => ['i32.shl', a, c(k)], G = ['global.get', '$g']
  const step = (n, s) => set(n, add(g(n), c(s)))
  const byte = (addr, ...memarg) => ['i32.load8_u', ...memarg, addr]
  const sum = (v) => set('$s', add(['i32.mul', g('$s'), c(31)], v))
  const tail = add(add(['i32.mul', g('$s'), c(7)], g('$k')), add(g('$p'), ['i32.load', c(4096)]))
  const fn = (out, ...body) => ['module', ['memory', ['export', '"m"'], 1], ['global', '$g', ['mut', 'i32'], ['i32.const', '4096']],
    ['func', '$f', ['export', '"f"'], ['param', '$k', 'i32'], ['param', '$n', 'i32'], ['result', 'i32'], ['local', '$s', 'i32'], ['local', '$p', 'i32'], ['local', '$q', 'i32'], ['local', '$t', 'i32'], ['local', '$u', 'i32'],
      set('$q', c(4096)), ['global.set', '$g', c(4096)], ...body, out]]
  const loop = (...body) => ['loop', '$l', ...body, ['br_if', '$l', ['i32.lt_s', ['local.tee', '$k', add(g('$k'), c(1))], g('$n')]]]
  const at = add(g('$q'), shl(g('$p'), 1))
  const FORMS = {
    // [the module, the pointers a round declares]
    'a scaled local beside a base': [fn(tail, loop(sum(byte(at)), step('$p', 3))), 1],
    'two reads of one sum': [fn(tail, loop(sum(byte(at)), sum(byte(add(at, c(2)), 'offset=5')), step('$p', 3))), 1],
    'a neighbour below the first read': [fn(tail, loop(sum(byte(at)), sum(byte(add(at, c(-3)))), step('$p', 3))), 1],
    'a scale shared through a tee': [fn(tail, loop(sum(byte(add(g('$q'), ['local.tee', '$t', shl(g('$p'), 1)]))), ['i32.store8', add(c(8192), g('$t')), g('$k')], sum(byte(add(c(8191), g('$t')))), step('$p', 3))), 2],
    'a tee read as a number too': [fn(tail, loop(sum(byte(add(g('$q'), ['local.tee', '$t', shl(g('$p'), 1)]))), ['i32.store8', add(c(8192), g('$t')), g('$k')], sum(g('$t')), step('$p', 3))), 1],
    'a tee read past the loop': [fn(add(tail, g('$t')), loop(sum(byte(add(g('$q'), ['local.tee', '$t', shl(g('$p'), 1)]))), ['i32.store8', add(c(8192), g('$t')), g('$k')], step('$p', 3))), 1],
    'a temporary a statement sets': [fn(tail, loop(set('$t', shl(g('$p'), 1)), sum(byte(add(g('$q'), g('$t')))), ['i32.store8', add(c(8192), g('$t')), g('$k')], step('$p', 3))), 2],
    'a temporary read ahead of its statement': [fn(tail, loop(sum(byte(add(g('$q'), g('$t')))), set('$t', shl(g('$p'), 1)), sum(byte(add(g('$q'), g('$t')))), step('$p', 3))), 1],
    'a temporary set twice': [fn(tail, loop(set('$t', shl(g('$p'), 1)), sum(byte(add(g('$q'), g('$t')))), set('$t', shl(g('$p'), 2)), sum(byte(add(g('$q'), g('$t')))), step('$p', 3))), 2],
    'a temporary of a temporary': [fn(tail, loop(set('$t', shl(g('$p'), 1)), set('$u', add(g('$q'), g('$t'))), sum(byte(g('$u'))), sum(byte(g('$u'), 'offset=1')), step('$p', 3))), 1],
    'a temporary read as a number too': [fn(tail, loop(set('$t', at), sum(byte(g('$t'))), sum(g('$t')), step('$p', 3))), 1],
    'a temporary of one read as a number too': [fn(tail, loop(set('$t', shl(g('$p'), 1)), set('$u', add(g('$q'), g('$t'))), sum(byte(g('$u'))), sum(g('$t')), step('$p', 3))), 1],
    'a temporary read past the loop': [fn(add(tail, g('$t')), loop(set('$t', at), sum(byte(g('$t'))), step('$p', 3))), 1],
    'a temporary that takes a byte with it': [fn(tail, loop(set('$t', add(at, byte(g('$q')))), sum(byte(at)), step('$p', 3))), 1],
    'an address held whole in a temporary': [fn(tail, loop(set('$t', at), sum(byte(g('$t'))), sum(byte(g('$t'), 'offset=1')), step('$p', 3))), 1],
    'a temporary of the trip before in a moving sum': [fn(tail, loop(sum(byte(add(add(g('$q'), g('$t')), g('$p')))), set('$t', ['i32.and', g('$k'), c(7)]), step('$p', 3))), 0],
    'a stepped local under a mask beside itself': [fn(tail, loop(sum(byte(add(at, ['i32.and', g('$p'), c(7)]))), step('$p', 3))), 0],
    'a scaled local stepped down': [fn(tail, set('$p', c(9000)), loop(sum(byte(at)), step('$p', -3))), 1],
    'two reads of a sum stepped down, and a store': [fn(tail, set('$p', c(9000)), loop(sum(byte(at)), sum(byte(add(at, c(-2)), 'offset=5')), ['i32.store8', add(at, c(1)), g('$k')], step('$p', -3))), 1],
    'a base in a global': [fn(tail, loop(sum(byte(add(G, shl(g('$p'), 1)))), step('$p', 3))), 1],
    'a base in a global the loop sets': [fn(tail, loop(sum(byte(add(G, shl(g('$p'), 1)))), ['global.set', '$g', add(G, c(1))], step('$p', 3))), 0],
    'two strides of one base': [fn(tail, loop(sum(byte(add(g('$q'), g('$p')))), sum(byte(add(g('$q'), shl(g('$p'), 2)))), step('$p', 3))), 2],
    'a pointer the loop came with': [fn(tail, loop(sum(byte(g('$q'))), sum(byte(g('$q'), 'offset=1')), step('$q', 1))), 0],
    'a pointer below a neighbour of its own': [fn(tail, set('$q', c(4100)), loop(sum(byte(g('$q'))), sum(byte(add(g('$q'), c(-4)))), step('$q', 1))), 1],
    'a local under a mask': [fn(tail, loop(sum(byte(add(g('$q'), ['i32.and', g('$p'), c(1023)]))), step('$p', 3))), 0],
    'an index read from memory': [fn(tail, loop(sum(byte(add(g('$q'), ['i32.load8_u', g('$p')]))), step('$p', 3))), 0],
    'two stepped locals in one sum': [fn(tail, loop(sum(byte(add(g('$q'), shl(g('$p'), 1)))), step('$p', 3), step('$q', 1))), 1],
    // what an address reads from memory may be another number the next trip, what it does on its way each trip does
    'an index a float in memory gives, which the trips store': [fn(tail, loop(sum(byte(add(add(g('$q'), ['i32.trunc_sat_f64_s', ['f64.load', c(20000)]]), g('$p')))),
      ['f64.store', c(20000), ['f64.convert_i32_s', ['i32.and', g('$k'), c(7)]]], step('$p', 3))), 0],
    'an address that sets a global the trips set': [fn(add(tail, G), loop(['global.set', '$g', g('$k')],
      sum(byte(add(add(g('$q'), ['i32.trunc_sat_f64_s', ['block', ['result', 'f64'], ['global.set', '$g', c(5)], ['f64.const', 2]]]), g('$p')))), step('$p', 3))), 0],
    // a sum nobody reads, whose terms set a global, or a byte
    'a number nobody reads that sets a global': [fn(add(tail, G), loop(sum(byte(g('$p'))),
      set('$u', ['i32.xor', g('$u'), ['block', ['result', 'i32'], ['global.set', '$g', add(G, g('$k'))], c(0)]]), step('$p', 3))), 0],
    'a number nobody reads that stores a byte': [fn(tail, loop(sum(byte(g('$p'))),
      set('$u', ['i32.xor', g('$u'), ['block', ['result', 'i32'], ['i32.store8', c(4096), g('$k')], c(0)]]), step('$p', 3))), 0],
  }
  const WORDS = [0, 1, 2, 3, 4, 5, 7, 8, 9, 100, 1000, -1, -2, -5, -1000, 2147483647, 2147483646, 2147483640, -2147483648, -2147483647, -2147483640]
  const trips = (k, n) => { for (let t = 1; t <= 3000; t++) { k = (k + 1) | 0; if (!(k < n)) return t } return null }
  const inst = (m) => { const e = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports; return (k, n) => { const bytes = new Uint8Array(e.m.buffer); for (let i = 0; i < 65536; i++) bytes[i] = (i * 37 + 11) & 255; return [e.f(k, n), bytes.reduce((h, b) => (h * 33 + b) | 0, 5)].join() } }
  for (const [name, [mod, pointers]] of Object.entries(FORMS)) {
    const written = inst(structuredClone(mod)), rounds = structuredClone(mod)
    unrollRounds(rounds)
    const text = JSON.stringify(rounds)
    ok(text.includes('$__round'), `${name}: in rounds`)
    is((text.match(/\["local","\$__rp\d+","i32"\]/g) || []).length, pointers, `${name}: the pointers a round declares`)
    const f = inst(rounds)
    let whole = 0
    for (const k of WORDS) for (const n of WORDS) {
      const t = trips(k, n)
      if (t == null) continue
      if (t >= 4) whole++
      is(f(k, n), written(k, n), `${name}: from ${k} to ${n}, ${t} trips`)
    }
    ok(whole > 3, `${name}: ${whole} pairs of a round or more`)
  }
  // an address a word's half from the lowest of its sum keeps its arithmetic
  const far = unrollRounds(fn(tail, loop(sum(byte(at)), sum(byte(add(at, c(0x40000000)))), step('$p', 3))))
  is((JSON.stringify(far).match(/\["local","\$__rp\d+","i32"\]/g) || []).length, 1, 'a sum a word\'s half apart: one pointer')
  ok(JSON.stringify(far).includes('1073741824'), 'and the far address as written')
  ok(!/offset=10737/.test(JSON.stringify(far)), 'at no offset')
  // nor does a sum that moves a word's quarter a trip take a pointer, up or down: a round's offsets would pass the half
  for (const s of [0x08000000, -0x08000000])
    is((JSON.stringify(unrollRounds(fn(tail, loop(sum(byte(at)), step('$p', s))))).match(/\["local","\$__rp\d+","i32"\]/g) || []).length, 0, `a sum stepped by ${s * 2} a trip: no pointer`)
  const round = (m) => { const t = JSON.stringify(unrollRounds(m)); const a = t.indexOf('["loop","$__round'); return t.slice(a, t.indexOf('["loop","$l"', a)) }
  // an access keeps its other memargs
  ok(round(fn(tail, loop(sum(['i32.load16_u', 'align=1', at]), step('$p', 3)))).split('"i32.load16_u","offset=').length - 1 === 3 &&
    round(fn(tail, loop(sum(['i32.load16_u', 'align=1', at]), step('$p', 3)))).split('"align=1"').length - 1 === 4, 'an alignment stays on each copy, past its offset')
  // the tee of an address that went is run by no trip of a round; one kept is
  ok(!round(FORMS['a scale shared through a tee'][0]).includes('"local.tee","$t"'), 'a tee only addresses read is not run by a round')
  is(round(FORMS['a tee read as a number too'][0]).split('"local.tee","$t"').length - 1, 4, 'a tee read as a number is run by each trip')
  is(round(FORMS['a tee read past the loop'][0]).split('"local.tee","$t"').length - 1, 4, 'and so is one read past the loop')
  // a statement that sets such a local is: `$t`'s runs in a round, and `$u`'s
  for (const [name, t, u = 0] of [['a temporary a statement sets', 0], ['a temporary set twice', 0], ['an address held whole in a temporary', 0], ['a temporary of a temporary', 0],
    ['a temporary read ahead of its statement', 4], ['a temporary read as a number too', 4], ['a temporary of one read as a number too', 4], ['a temporary read past the loop', 4], ['a temporary that takes a byte with it', 4]]) {
    const text = round(FORMS[name][0]), runs = (l) => text.split(`"local.set","${l}"`).length - 1
    is([runs('$t'), runs('$u')], [t, u], `${name}: the statements a round runs`)
  }
})

test('unrollRounds: which loops it leaves', () => {
  const g = n => ['local.get', n], c = v => ['i32.const', String(v)], set = (n, v) => ['local.set', n, v]
  const step = (n, s) => set(n, ['i32.add', g(n), c(s)])
  const work = set('$s', ['i32.add', g('$s'), ['i32.load8_u', g('$p')]])
  const fn = (...body) => ['module', ['func', '$f', ['param', '$k', 'i32'], ['param', '$n', 'i32'], ['local', '$s', 'i32'], ['local', '$p', 'i32'], ...body]]
  const tee = (rel = 'i32.lt_s', s = 1, n = g('$n')) => ['br_if', '$l', [rel, ['local.tee', '$k', ['i32.add', g('$k'), c(s)]], n]]
  const rounds = (m) => JSON.stringify(unrollRounds(m)).split('$__round').length - 1 > 0
  is(rounds(fn(['loop', '$l', work, step('$p', 1), tee()])), true, 'a counted loop of straight work')
  // (a loop tested at its top is a strip of lanes: a map, each trip its own)
  const topped = (test, ...body) => fn(['block', '$b', ['loop', '$l', ['br_if', '$b', test], ...body, ['br', '$l']]])
  const mapped = ['i32.store8', g('$p'), ['i32.add', ['i32.load8_u', g('$p')], g('$k')]]
  is(rounds(topped(['i32.ge_s', g('$k'), g('$n')], mapped, step('$k', 1))), true, 'a loop tested at its top, as a strip of lanes is')
  is(rounds(topped(['i32.ge_s', g('$k'), g('$n')], work, step('$k', 1))), true, 'a strip that hands a sum from trip to trip')
  is(rounds(topped(['i32.eq', g('$k'), g('$n')], mapped, step('$k', 1))), true, 'a loop that leaves where its counter meets the bound')
  is(rounds(topped(['i32.ne', g('$k'), g('$n')], mapped, step('$k', 1))), false, 'one that leaves where it does not')
  is(rounds(topped(['i32.ge_s', g('$k'), g('$n')], mapped)), false, 'a top-test loop that steps no counter')
  is(rounds(topped(['i32.ge_s', g('$k'), g('$n')], mapped, step('$k', 1), ['br_if', '$l', g('$s')])), false, 'a second way round')
  is(rounds(topped(['i32.ge_s', ['local.tee', '$k', ['i32.add', g('$k'), c(1)]], g('$n')], mapped)), false, 'a top test that steps its counter: the first test is of the counter stepped')
  is(rounds(fn(['block', '$b', ['loop', '$l', ['br_if', '$l', ['i32.ge_s', g('$k'), g('$n')]], mapped, step('$k', 1), ['br', '$l']]])), false, 'a first test that goes round')
  is(rounds(fn(['block', '$b', ['loop', '$l', ['br_if', '$b', ['i32.ge_s', g('$k'), g('$n')]], mapped, step('$k', 1), ['br', '$b']]])), false, 'a body that ends by leaving')
  // a strip is counted as a round holds it, its accesses' addresses one each; a loop of scalars as it is written
  const at = () => ['i32.add', g('$n'), ['i32.shl', g('$k'), c(0)]]
  const indexed = ['i32.store8', at(), ['i32.add', ['i32.load8_u', at()], c(1)]]
  is(rounds(topped(['i32.ge_s', g('$k'), g('$n')], ...Array(4).fill(indexed), step('$k', 1))), true, 'a top-test body of 56 instructions that is 24 off pointers')
  is(rounds(fn(['loop', '$l', ...Array(4).fill(indexed), step('$k', 1), ['br_if', '$l', ['i32.lt_s', g('$k'), g('$n')]]])), false, 'the same body tested at the bottom')
  is(rounds(fn(['loop', '$l', ...Array(3).fill(indexed), ['br_if', '$l', ['i32.lt_s', ['local.tee', '$k', ['i32.add', g('$k'), c(1)]], g('$n')]]])), true, 'three of them, 42 as written')
  is(rounds(topped(['i32.ge_s', g('$k'), g('$n')], ...Array(9).fill(indexed), step('$k', 1))), false, 'a top-test body of 54 off pointers')
  is(rounds(fn(['loop', '$l', work, tee('i32.le_s')])), false, 'a test that admits its bound')
  is(rounds(fn(['loop', '$l', work, tee('i32.ne')])), true, 'a counter that has not met its bound')
  is(rounds(fn(['loop', '$l', work, tee('i32.eq')])), false, 'and one that goes round where it has')
  is(rounds(fn(['loop', '$l', work, tee('i32.lt_s', -1)])), false, 'a counter stepped away from its bound')
  is(rounds(fn(['loop', '$l', work, tee('i32.gt_s', 1)])), false, 'and one stepped up under a test from above')
  is(rounds(fn(['loop', '$l', work, tee('i32.gt_s', -1)])), true, 'a counter stepped down to a bound')
  is(rounds(fn(['loop', '$l', work, tee('i32.ge_s', -1)])), true, 'and one that may reach it')
  is(rounds(fn(['loop', '$l', work, tee('i32.lt_s', 1, ['i32.load', g('$p')])])), false, 'a bound read from memory')
  is(rounds(fn(['loop', '$l', work, step('$n', 1), tee()])), false, 'a bound the loop writes')
  is(rounds(fn(['loop', '$l', work, step('$k', 1), tee()])), false, 'a counter stepped twice')
  is(rounds(fn(['loop', '$l', step('$k', 1), set('$s', ['i32.add', g('$s'), g('$k')]), ['br_if', '$l', ['i32.lt_s', g('$k'), g('$n')]]])), false, 'a counter read after its step')
  is(rounds(fn(['loop', '$l', work, ['call', '$f', g('$k'), g('$n')], tee()])), false, 'a call in the body')
  is(rounds(fn(['block', '$b', ['loop', '$l', work, ['br_if', '$b', g('$s')], tee()]])), false, 'a way out of the body')
  is(rounds(fn(['loop', '$l', ['if', g('$s'), ['then', work]], tee()])), false, 'a choice in the body')
  is(rounds(fn(['loop', '$l', ...Array(12).fill(work), tee()])), false, 'a body past the bound')
  is(rounds(fn(['loop', '$l', ...Array(8).fill(work), tee()])), true, 'a body at it')
  const nest = unrollRounds(fn(['loop', '$o', ['loop', '$l', work, step('$p', 1), tee()], ['br_if', '$o', ['i32.lt_s', ['local.tee', '$p', ['i32.add', g('$p'), c(1)]], c(99)]]]))
  is(JSON.stringify(nest).split('"loop"').length - 1, 3, 'a nest: the inner loop in rounds, the outer as written')
  const one = unrollRounds(fn(['loop', '$l', work, step('$p', 1), tee()]))
  is(JSON.stringify(one).split('"$__lim0"').length - 1, 3, 'a round\'s limit is a local of its own: declared, set and read')
  const lit = unrollRounds(fn(['loop', '$l', work, step('$p', 1), tee('i32.lt_s', 1, c(37))]))
  ok(JSON.stringify(lit).includes('$__round') && !JSON.stringify(lit).includes('$__lim'), 'a literal bound\'s limit is a literal: no local')
  ok(JSON.stringify(one).includes('"offset=3"'), 'the fourth copy reads its pointer three steps on, in the memarg')
  const blocks = unrollRounds(fn(['loop', '$l', ['block', '$x', work], step('$p', 1), tee()]))
  is(new Set(JSON.stringify(blocks).match(/\$x_r\d+/g)).size, 4, 'each copy names its block afresh')
})

// The step a trip shares with its test through a copy (`(local.tee $c (i32.add (local.get $k) (i32.const 1)))`
// in the work, `(local.tee $k (local.get $c))` in the test: what an optimizer's shared subexpression leaves of
// `a[i] = i + 1`), read as the counter's step (addr-model.js readLoop). A round runs no test: a copy the test
// alone reads is written by no trip of a round, one the work or the code past the loop reads by each.
test('unrollRounds: a step the test tees back from a copy', () => {
  const g = n => ['local.get', n], c = v => ['i32.const', String(v)], set = (n, v) => ['local.set', n, v], add = (a, b) => ['i32.add', a, b]
  const sum = (v) => set('$s', add(['i32.mul', g('$s'), c(31)], v))
  const next = () => add(g('$k'), c(1)), copy = () => ['local.tee', '$c', next()]
  const back = (from = g('$c'), n = g('$n')) => ['br_if', '$l', ['i32.lt_s', ['local.tee', '$k', from], n]]
  const fn = (out, ...body) => ['module', ['memory', ['export', '"m"'], 1],
    ['func', '$f', ['export', '"f"'], ['param', '$k', 'i32'], ['param', '$n', 'i32'], ['result', 'i32'], ['local', '$s', 'i32'], ['local', '$c', 'i32'], ['local', '$d', 'i32'],
      set('$c', c(77)), ...body, out]]
  const tail = add(['i32.mul', g('$s'), c(7)], g('$k'))
  const FORMS = {
    // [the module, the copy's tees a round runs (null: no rounds)]
    'a copy the test alone reads': [fn(tail, ['loop', '$l', sum(copy()), back()]), 0],
    'a copy in a stored value': [fn(tail, ['loop', '$l', ['i32.store8', add(c(4096), g('$k')), copy()], sum(['i32.load8_u', add(c(4095), g('$k'))]), back()]), 0],
    'a copy the work reads too': [fn(tail, ['loop', '$l', sum(copy()), sum(['i32.xor', g('$c'), g('$s')]), back()]), 4],
    'a copy the work reads ahead of its write': [fn(tail, ['loop', '$l', sum(g('$c')), sum(copy()), back()]), 4],
    'a copy read past the loop': [fn(add(tail, g('$c')), ['loop', '$l', sum(copy()), back()]), 4],
    'a copy inside an address': [fn(tail, ['loop', '$l', sum(['i32.load8_u', add(c(4096), copy())]), back()]), 0],
    'a copy inside an address, read past the loop': [fn(add(tail, g('$c')), ['loop', '$l', sum(['i32.load8_u', add(c(4096), copy())]), back()]), 4],
    'a copy a statement sets': [fn(tail, ['loop', '$l', sum(g('$k')), set('$c', next()), back()]), 0],
    'a copy written twice': [fn(tail, ['loop', '$l', sum(copy()), sum(copy()), back()]), null],
    'a copy written in a block': [fn(tail, ['loop', '$l', ['block', '$x', sum(copy())], back()]), null],
    'a copy the test writes too': [fn(tail, ['loop', '$l', sum(copy()), back(g('$c'), ['local.tee', '$c', g('$n')])]), null],
    'a copy that is no step': [fn(tail, ['loop', '$l', sum(['local.tee', '$c', add(['i32.shl', g('$k'), c(1)], c(1))]), back()]), null],
    'a copy of another local\'s step': [fn(tail, ['loop', '$l', sum(['local.tee', '$c', add(g('$d'), c(1))]), set('$d', add(g('$d'), c(1))), back()]), null],
    'a counter the work writes too': [fn(tail, ['loop', '$l', sum(copy()), set('$k', add(g('$k'), c(0))), back()]), null],
  }
  const inst = (m) => { const e = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports; return (k, n) => { const bytes = new Uint8Array(e.m.buffer); for (let i = 0; i < 65536; i++) bytes[i] = (i * 37 + 11) & 255; return [e.f(k, n), bytes.reduce((h, b) => (h * 33 + b) | 0, 5)].join() } }
  for (const [name, [mod, tees]] of Object.entries(FORMS)) {
    const written = inst(structuredClone(mod)), rounds = structuredClone(mod)
    unrollRounds(rounds)
    const text = JSON.stringify(rounds), a = text.indexOf('["loop","$__round')
    is(a >= 0, tees != null, `${name}: ${tees != null ? 'in rounds' : 'as written'}`)
    if (tees != null) is(text.slice(a, text.indexOf('["loop","$l"', a)).split('"local.tee","$c"').length - 1, tees, `${name}: the copy's tees in a round`)
    const f = inst(rounds)
    for (const k of [0, 1, 2, 3, 5, 8, 100]) for (const n of [0, 1, 4, 5, 6, 7, 8, 9, 12, 64, 101, 400])
      is(f(k, n), written(k, n), `${name}: from ${k} to ${n}`)
  }
})

// A loop tested at its top (the form a strip of lanes keeps) in rounds: against the loop as written
// from every start and bound of the grid, the starts past the bound among them (no trip at all).
test('unrollRounds: a loop tested at its top answers as the loop written', () => {
  const g = n => ['local.get', n], c = v => ['i32.const', String(v)], set = (n, v) => ['local.set', n, v]
  const step = (n, s) => set(n, ['i32.add', g(n), c(s)])
  // (a map: each trip stores a byte of the second kilobyte from one of the first, and hands the next nothing)
  const put = (v) => ['i32.store8', ['i32.add', ['i32.and', g('$k'), c(1023)], c(1024)], v]
  const fn = (test, ...body) => ['module', ['memory', ['export', '"m"'], 1], ['global', '$hit', ['export', '"hit"'], ['mut', 'i32'], c(0)],
    ['func', '$f', ['export', '"f"'], ['param', '$k', 'i32'], ['param', '$n', 'i32'], ['result', 'i32'], ['local', '$p', 'i32'],
      ['block', '$b', ['loop', '$l', ['br_if', '$b', test], ...body, ['br', '$l']]],
      ['i32.add', ['i32.mul', g('$k'), c(7)], g('$p')]]]
  const byte = ['i32.load8_u', ['i32.and', g('$k'), c(1023)]]
  const FORMS = {
    'a signed test': [fn(['i32.ge_s', g('$k'), g('$n')], put(['i32.add', byte, g('$p')]), step('$p', 3), step('$k', 1)), 1, false],
    'an unsigned test by three': [fn(['i32.ge_u', g('$k'), g('$n')], put(['i32.xor', g('$k'), byte]), step('$k', 3)), 3, true],
    'a literal bound': [fn(['i32.ge_s', g('$k'), c(37)], put(['i32.mul', byte, c(3)]), step('$k', 2), step('$p', 1)), 2, false, 37],
    // a strip that counts down leaves below its bound, or at it
    'down, leaving at its bound': [fn(['i32.le_s', g('$k'), g('$n')], put(['i32.add', byte, g('$p')]), step('$p', 3), step('$k', -1)), -1, false, null, 'gt'],
    'down, leaving below it': [fn(['i32.lt_s', g('$k'), g('$n')], put(['i32.xor', g('$k'), byte]), step('$k', -2)), -2, false, null, 'ge'],
    'down unsigned by three': [fn(['i32.le_u', g('$k'), g('$n')], put(byte), step('$k', -3)), -3, true, null, 'gt'],
    'down to minus one, as a strip of lanes leaves': [fn(['i32.le_s', g('$k'), c(-1)], put(['i32.mul', byte, c(5)]), step('$k', -2), step('$p', 1)), -2, false, -1, 'gt'],
  }
  const WORDS = [0, 1, 2, 3, 4, 5, 7, 8, 9, 100, 1000, -1, -2, -5, -1000, 2147483647, 2147483646, 2147483640, -2147483648, -2147483647, -2147483640]
  // (the relation the loop goes round by: below its bound, above it, or at it and above)
  const goes = { lt: (k, n) => k < n, gt: (k, n) => k > n, ge: (k, n) => k >= n }
  const trips = (k, n, s, unsigned, by = 'lt') => { for (let t = 0; t <= 3000; t++) { if (!(unsigned ? goes[by](k >>> 0, n >>> 0) : goes[by](k, n))) return t; k = (k + s) | 0 } return null }
  // (the answer and the bytes stored, in one word)
  const inst = (m) => {
    const e = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports
    const f = (k, n) => {
      const bytes = new Uint8Array(e.m.buffer)
      for (let i = 0; i < 2048; i++) bytes[i] = (i * 37 + 11) & 255
      e.hit.value = 0
      let h = e.f(k, n)
      for (let i = 1024; i < 2048; i++) h = (Math.imul(h, 31) + bytes[i]) | 0
      return h
    }
    f.entered = () => e.hit.value === 1
    return f
  }
  const flagged = (m) => { walk(m, n => { if (n[0] === 'loop' && String(n[1]).startsWith('$__round')) n.splice(2, 0, ['global.set', '$hit', c(1)]) }); return m }
  const small = (v) => v >= 0 && v <= 1000
  for (const [name, [mod, s, unsigned, lit, by]] of Object.entries(FORMS)) {
    const written = inst(structuredClone(mod)), rounds = structuredClone(mod)
    unrollRounds(rounds)
    ok(JSON.stringify(rounds).includes('$__round'), `${name}: in rounds`)
    const f = inst(flagged(rounds))
    let ran = 0, whole = 0, none = 0, entered = 0
    for (const k of WORDS) for (const n of lit == null ? WORDS : [lit]) {
      const t = trips(k, lit ?? n, s, unsigned, by)
      if (t == null) continue
      ran++
      if (t >= 4) whole++
      if (t === 0) none++
      is(f(k, n), written(k, n), `${name}: from ${k} to ${lit ?? n}, ${t} trips`)
      if (small(k) && (lit != null || small(n))) { is(f.entered(), t >= 4, `${name}: from ${k} to ${lit ?? n}, ${t} trips: the rounds entered`); if (t >= 4) entered++ }
    }
    ok(ran > 10 && whole > 3 && none > 0 && entered > 1, `${name}: ${ran} pairs ran, ${whole} of a round or more, ${none} of no trip, ${entered} seen entered`)
  }
})

// A round that stores to several arrays writes each array's stores together, behind tests of the
// pointers' distances (`storesOf`). Each form against the loop as written, its arrays at every distance of
// a grid: the distances at which a store that waited would be passed by a read or a store of its bytes
// among them, where the rounds must not be entered.
test('unrollRounds: a round\'s stores to several arrays stand together, wherever the arrays lie', () => {
  const g = n => ['local.get', n], c = v => ['i32.const', String(v)], set = (n, v) => ['local.set', n, v]
  const step = (n, s) => set(n, ['i32.add', g(n), c(s)])
  const P = ['$a', '$b', '$p', '$q', '$r']
  // f(a, b, p, q, r, n): five pointers, each a distance from the middle of the page, and the trips
  // the counter climbs to n; a body that ends in `down` counts from n - 1 to zero and with it: n trips either way
  const up = ['br_if', '$l', ['i32.lt_s', ['local.tee', '$k', ['i32.add', g('$k'), c(1)]], g('$n')]]
  const down = ['br_if', '$l', ['i32.ge_s', ['local.tee', '$k', ['i32.add', g('$k'), c(-1)]], c(0)]]
  const fn = (...body) => {
    const own = body[body.length - 1] === down
    return ['module', ['memory', ['export', '"m"'], 1], ['global', '$hit', ['export', '"hit"'], ['mut', 'i32'], c(0)],
      ['func', '$f', ['export', '"f"'], ...P.map(p => ['param', p, 'i32']), ['param', '$n', 'i32'], ['local', '$k', 'i32'],
        ...P.map(p => set(p, ['i32.add', g(p), c(2048)])), ...(own ? [set('$k', ['i32.sub', g('$n'), c(1)])] : []),
        ['loop', '$l', ...body, ...(own ? [] : [up])]]]
  }
  const ld = (p, off = 0) => ['i32.load8_u', ...(off ? [`offset=${off}`] : []), g(p)]
  const st = (p, v, off = 0) => ['i32.store8', ...(off ? [`offset=${off}`] : []), g(p), v]
  const all = (s) => P.map(p => step(p, s))
  const near = [-9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9], wide = [-36, -33, -32, -31, -28, -24, -17, -16, -12, -9, -8, -7, -4, -1, 0, 1, 4, 7, 8, 9, 12, 16, 17, 24, 28, 31, 32, 33, 36]
  const FORMS = {
    // [the body, the stores' pointers in a round's order, the distances of p and q from a]
    'two arrays from two': [[st('$p', ['i32.add', ld('$a'), c(7)]), st('$q', ['i32.mul', ld('$b'), c(3)]), ...all(1)], 'ppppqqqq', near],
    'the second reads ahead of the first\'s stores': [[st('$p', ['i32.add', ld('$a'), c(7)], 1), st('$q', ['i32.add', ld('$p', 2), ld('$b', 1)]), ...all(1)], 'ppppqqqq', near],
    'three arrays': [[st('$p', ['i32.add', ld('$a'), c(7)]), st('$q', ['i32.xor', ld('$b'), g('$k')]), st('$r', ['i32.add', ld('$a', 1), ld('$b')]), ...all(1)], 'ppqqrrppqqrr', near],
    'an array stored twice a trip': [[st('$p', ld('$a')), st('$q', ld('$b'), 1), st('$p', ['i32.add', ld('$q', 2), c(1)], 2), ...all(1)], 'ppppppppqqqq', near],
    'words': [[['i32.store', g('$p'), ['i32.add', ['i32.load', g('$a')], c(7)]], ['i32.store', g('$q'), ['i32.mul', ['i32.load', g('$b')], c(3)]], ...all(4)], 'ppppqqqq', wide],
    // (the runs are apart over all the trips left: p or q at the end of a's run, 10 and 11 for four trips, and where a
    // read of a's fourth round meets a store of the trip before it, 27 to 29 for seventeen)
    'a record beside two runs': [[st('$p', ['i32.add', ld('$a'), ld('$a', 2)]), st('$q', ld('$a', 1)), step('$a', 3), step('$p', 1), step('$q', 1)], 'ppppqqqq', [...near, 10, 11, 12, 27, 28, 29, 30], [1, 4, 5, 9, 13, 17]],
    'a constant stored': [[st('$p', c(5)), st('$q', ['i32.add', ld('$a'), ld('$p', 1)]), ...all(1)], 'ppppqqqq', near],
    // arrays walked downward: a store that waits is passed by the reads below it
    'two arrays from two, downward': [[st('$p', ['i32.add', ld('$a'), c(7)]), st('$q', ['i32.mul', ld('$b'), c(3)]), ...all(-1)], 'ppppqqqq', near],
    'three arrays, downward': [[st('$p', ['i32.add', ld('$a'), c(7)]), st('$q', ['i32.xor', ld('$b'), g('$k')]), st('$r', ['i32.add', ld('$a', 1), ld('$b')]), ...all(-1)], 'ppqqrrppqqrr', near],
    'words, downward': [[['i32.store', g('$p'), ['i32.add', ['i32.load', g('$a')], c(7)]], ['i32.store', g('$q'), ['i32.mul', ['i32.load', g('$b')], c(3)]], ...all(-4)], 'ppppqqqq', wide],
    'one array up and one down': [[st('$p', ['i32.add', ld('$a'), c(7)]), st('$q', ['i32.mul', ld('$b'), c(3)]), step('$a', 1), step('$b', 1), step('$p', 1), step('$q', -1)], 'ppppqqqq', [...near, 10, 11, 12, 13, 27, 28, 29, 30], [1, 4, 5, 9, 13, 17]],
    // (the counter itself counting down to zero and with it: the trips left are its distance and one; q at 2n - 3
    // from a is where the last trip of the last round reads what the trip before stored, 13 for 8 trips and 29 for 16)
    'a counter that counts down, one array up and one down': [[st('$p', ['i32.add', ld('$a'), c(7)]), st('$q', ['i32.mul', ld('$b'), c(3)]), step('$a', 1), step('$b', 1), step('$p', 1), step('$q', -1), down], 'ppppqqqq', [...near, 10, 11, 12, 13, 27, 28, 29, 30], [1, 4, 5, 8, 9, 13, 16, 17]],
  }
  const inst = (m) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports
  const run = (e, args) => {
    const bytes = new Uint8Array(e.m.buffer)
    for (let i = 1900; i < 2300; i++) bytes[i] = (i * 37 + 11) & 255
    e.hit.value = 0
    e.f(...args)
    let h = 0
    for (let i = 1900; i < 2300; i++) h = (Math.imul(h, 31) + bytes[i]) | 0
    return h
  }
  for (const [name, [body, order, dist, trips = [1, 4, 5, 9, 13]]] of Object.entries(FORMS)) {
    const mod = fn(...body), written = inst(structuredClone(mod)), rounds = structuredClone(mod)
    unrollRounds(rounds)
    let round = null
    walk(rounds, n => { if (n[0] === 'loop' && String(n[1]).startsWith('$__round')) round = n })
    ok(round, `${name}: in rounds`)
    if (!round) continue
    // (the stores' pointers in the order they are written, named p, q, r by first appearance)
    const names = []
    const letter = (ptr) => { if (!names.includes(ptr)) names.push(ptr); return 'pqr'[names.indexOf(ptr)] }
    is(round.filter(n => Array.isArray(n) && /\.store/.test(n[0])).map(n => letter(n.find(x => Array.isArray(x) && x[0] === 'local.get')[1])).join(''), order, `${name}: each array's stores together`)
    round.splice(2, 0, ['global.set', '$hit', c(1)])
    const e = inst(rounds)
    let entered = 0, kept = 0, wrong = 0
    for (const dp of dist) for (const dq of dist) for (const db of [0, 3, 64]) for (const dr of [100, dp + 2]) for (const n of trips) {
      const args = [0, db, dp, dq, dr, n]
      const got = run(e, args), want = run(written, args)
      if (n >= 4) e.hit.value ? entered++ : kept++
      if (got !== want && wrong++ < 3) is(got, want, `${name}: p ${dp}, q ${dq}, b ${db}, r ${dr} from a, ${n} trips`)
    }
    is(wrong, 0, `${name}: memory as the loop written leaves it at every distance`)
    ok(entered > 100 && kept > 100, `${name}: the rounds entered at ${entered} placements and not at ${kept}`)
  }
  // in place and far apart the rounds are entered; a read a trip ahead of a waiting store's bytes keeps the loop as written
  const mod = fn(...FORMS['two arrays from two'][0]), rounds = structuredClone(mod)
  unrollRounds(rounds)
  walk(rounds, n => { if (n[0] === 'loop' && String(n[1]).startsWith('$__round')) n.splice(2, 0, ['global.set', '$hit', c(1)]) })
  const e = inst(rounds), enters = (...args) => { run(e, [...args, 8]); return e.hit.value === 1 }
  is(enters(0, 40, 0, 40, 100), true, 'in place: each array over what it reads')
  is(enters(0, 0, 0, 0, 100), false, 'every array one: the second statement reads what the first stored')
  is(enters(0, 40, 80, 120, 100), true, 'far apart')
  is(enters(0, 40, 80, -1 + 0, 100), true, 'a store behind the reads of its own trip')
  is(enters(0, 40, -1, 120, 100), true, 'p a byte behind a: the reads run ahead of it')
  is(enters(0, 40, 1, 120, 100), false, 'p a byte ahead of a: the next trip reads what this one stores')
  is(enters(0, 40, 3, 120, 100), false, 'three ahead: the round\'s last trip reads the first\'s')
  is(enters(0, 40, 4, 120, 100), true, 'four ahead: no trip of a round reads another\'s')
  is(enters(0, 40, 80, 81, 100), false, 'q a byte ahead of p: p\'s later stores would be written over the wrong way round')
  // an array walked down covers the bytes below its start: one that climbs from the byte above it is apart
  const mixed = fn(...FORMS['one array up and one down'][0]), turned = structuredClone(mixed)
  unrollRounds(turned)
  walk(turned, n => { if (n[0] === 'loop' && String(n[1]).startsWith('$__round')) n.splice(2, 0, ['global.set', '$hit', c(1)]) })
  const t = inst(turned), goes = (...args) => { run(t, [...args, 8]); return t.hit.value === 1 }
  is(goes(0, 40, -29, -30, 100), true, 'p climbing from the byte above q, which is walked down: apart')
  is(goes(0, 40, -30, -29, 100), false, 'p starting on q\'s first byte but one: they meet')
  is(goes(0, 40, -44, -30, 100), false, 'p climbing in eight trips onto the last byte q walks down to')
  is(goes(0, 40, -45, -30, 100), true, 'p ending a byte short of it')
})

test('unrollRounds: stores to several arrays that cannot stand together leave the loop as written', () => {
  const g = n => ['local.get', n], c = v => ['i32.const', String(v)], set = (n, v) => ['local.set', n, v]
  const step = (n, s) => set(n, ['i32.add', g(n), c(s)])
  const P = ['$a', '$p', '$q', '$r', '$t', '$u', '$v']
  const fn = (...body) => ['module', ['memory', 1], ['func', '$f', ...P.map(p => ['param', p, 'i32']), ['param', '$n', 'i32'], ['local', '$k', 'i32'],
    ['loop', '$l', ...body, ...P.map(p => step(p, 1)), ['br_if', '$l', ['i32.lt_s', ['local.tee', '$k', ['i32.add', g('$k'), c(1)]], g('$n')]]]]]
  const ld = (p) => ['i32.load8_u', g(p)], st = (p, v) => ['i32.store8', g(p), v]
  const text = (...body) => JSON.stringify(unrollRounds(fn(...body)))
  const rounds = (...body) => text(...body).includes('$__round'), held = (...body) => text(...body).includes('$__rv')
  ok(rounds(st('$p', ld('$a')), st('$q', ld('$a'))) && held(st('$p', ld('$a')), st('$q', ld('$a'))), 'two arrays: in rounds, their values held')
  ok(rounds(st('$p', ld('$a'))) && !held(st('$p', ld('$a'))), 'one array: in rounds, its stores where they stood')
  ok(rounds(st('$p', ld('$a')), ['i32.store8', 'offset=1', g('$p'), ld('$a')]) && !held(st('$p', ld('$a')), ['i32.store8', 'offset=1', g('$p'), ld('$a')]), 'one array stored twice: the same')
  ok(rounds(set('$n', ['i32.add', ld('$a'), c(0)])) === false, '(a bound the loop writes)')
  // a cell no trip moves is no array's: two of them are stores where they stood, and one beside an array too
  const cell = (at, v) => ['i32.store8', c(at), v]
  ok(rounds(cell(64, ['i32.add', ['i32.load8_u', c(64)], g('$k')]), cell(65, ['i32.load8_u', c(64)])) && !held(cell(64, g('$k')), cell(65, g('$k'))), 'two cells that stand still: in rounds, nothing held')
  ok(rounds(st('$p', ld('$a')), cell(64, g('$k'))) && !held(st('$p', ld('$a')), cell(64, g('$k'))), 'an array and a cell: the same')
  is(rounds(st('$p', ld('$a')), st('$q', ld('$a')), cell(64, g('$k'))), false, 'two arrays and a cell: the cell is an access off no pointer')
  ok(rounds(st('$p', ld('$a')), ['i32.store8', ['i32.sub', c(4000), g('$k')], ld('$a')]) && held(st('$p', ld('$a')), ['i32.store8', ['i32.sub', c(4000), g('$k')], ld('$a')]), 'an array and one written downward: two arrays, apart over the trips left')
  is(rounds(st('$p', ld('$a')), ['i32.store8', ['i32.mul', g('$k'), g('$k')], ld('$a')]), false, 'an array and one written at an address no step moves evenly')
  is(rounds(st('$p', ['i32.div_u', ld('$a'), g('$k')]), st('$q', ld('$a'))), false, 'a division beside two arrays: a trap would find a store missing')
  is(rounds(st('$p', ['i32.div_u', ld('$a'), g('$k')])), true, 'a division beside one array')
  is(rounds(st('$p', ld('$a')), ['i32.store8', ['i32.and', g('$k'), c(255)], ld('$a')]), false, 'a store at an address no pointer reads')
  is(rounds(st('$p', ['i32.load8_u', ['i32.and', g('$k'), c(255)]]), st('$q', ld('$a'))), false, 'a read at one')
  is(rounds(st('$p', ld('$a')), ['drop', ['i32.add', ['i32.load8_u', g('$q')], c(1)]], st('$q', ld('$a'))), true, 'a read that is no statement of its own is still a read off a pointer')
  is(rounds(st('$p', ld('$a')), st('$q', ld('$p'))), false, 'a read of what its own trip stored')
  is(rounds(st('$p', ld('$a')), st('$q', ['i32.load8_u', 'offset=1', g('$p')])), true, 'a read ahead of it')
  is(rounds(['i32.store8', 'offset=1', g('$p'), ld('$a')], st('$q', ld('$p'))), false, 'a read of what the trip before stored')
  is(rounds(...['$p', '$q', '$r', '$t'].map(p => st(p, ld('$a')))), true, 'four arrays')
  is(rounds(...['$p', '$q', '$r', '$t', '$u'].map(p => st(p, ld('$a')))), false, 'five: more values than wait in registers')
  is(rounds(st('$p', ld('$a')), ['memory.fill', g('$q'), c(0), c(1)], st('$q', ld('$a'))), false, 'a fill between them')
  is(rounds(st('$p', ld('$a')), ['block', '$x', st('$q', ld('$a'))]), false, 'a store that is no statement of its own')
  is(rounds(st('$p', ['i32.rem_s', ld('$a'), g('$k')]), st('$q', ld('$a'))), false, 'a remainder beside two arrays')
  is(rounds(st('$p', ['i32.rem_s', ld('$a'), c(7)]), st('$q', ['i32.div_u', ld('$a'), c(3)])), true, 'a remainder and a division by literals: neither traps')
  is(rounds(st('$p', ['i32.rem_u', ld('$a'), c(0)]), st('$q', ld('$a'))), false, 'a remainder by zero')
  is(rounds(st('$p', ['i32.div_s', ld('$a'), c(-1)]), st('$q', ld('$a'))), false, 'a signed division by -1: the least word traps')
  is(rounds(st('$p', ['i32.rem_s', ld('$a'), c(-1)]), st('$q', ['i32.div_s', ld('$a'), c(-2)])), true, 'a signed remainder by -1 and a division by -2 do not')
  is(rounds(st('$p', ['i32.trunc_f64_s', ['f64.load', g('$a')]]), st('$q', ld('$a'))), false, 'a conversion that traps')
  is(rounds(st('$p', ['i32.trunc_sat_f64_s', ['f64.load', g('$a')]]), st('$q', ld('$a'))), true, 'one that does not')
})

// The rounds come after the passes that take a loop apart by what it does (optimize/pass-table.js): a ring's
// laps, a pointer's exit test. Written out first, a ring stepped `p = (p + 1) % M` kept its remainder in each
// of a round's four trips, where a lap has none: 2.2 ns a sample where 0.86, for M of 441. The lap itself is
// written out in rounds however the step is spelled: its value waits in a local that holds an address elsewhere
// in the trip, and kept for that, it left the rounds to the reset under a test alone.
test('unrollRounds: a ring is walked in laps, its laps in rounds, however its step is written', () => {
  const STEPS = ['p = (p + 1) % M', 'p++; if (p === M) p = 0', 'p = p + 1 === M ? 0 : p + 1', 'p = p + 1 < M ? p + 1 : 0']
  const ring = (M, step) => `const N = 1024, M = ${M}
const ring = new Float64Array(M), x = new Float64Array(N), y = new Float64Array(N)
for (let i = 0; i < N; i++) x[i] = (i * 7 % 13) * 0.25
export let run = (n) => { let p = 0, s = 0; for (let i = 0; i < n; i++) { s += x[i] - ring[p]; ring[p] = x[i]; y[i] = s; ${step} } return n ? y[n - 1] + ring[0] + p : 0 }`
  for (const M of [441, 16, 7]) for (const step of STEPS) {
    // (the calls in one order on a module of its own: the ring holds what the calls before left)
    const src = ring(M, step), NS = [0, 1, 3, 4, 5, 6, 7, 8, 15, 16, 17, 440, 441, 442, 1024, 9, 0], want = oracle(src).run, wants = NS.map(n => want(n))
    for (const optimize of new Set([...levels(0, 2, 3), 'speed'])) {
      const got = jz(src, { optimize }).exports.run
      NS.forEach((n, k) => is(got(n), wants[k], `a ring of ${M}, ${step}, at ${JSON.stringify(optimize)}: run(${n}), call ${k}`))
    }
    if (onKernel()) continue
    const loops = [...funcWat(compile(src, { optimize: 'speed', wat: true }), 'run').matchAll(/\(loop (\$__(?:rl|round))/g)].map(m => m[1])
    is(loops.slice(0, 2), ['$__rl', '$__round'], `a ring of ${M}, ${step}: its laps ahead of any round, the first lap's trips in rounds`)
  }
})

test('unrollRounds: kernels of every remainder answer what the host answers', () => {
  const KERNELS = {
    'a sparse row': `const dot = (ptr, col, val, x, y, rows) => { for (let r = 0; r < rows; r++) { let s = 0; const end = ptr[r + 1]; for (let k = ptr[r]; k < end; k++) s += val[k] * x[col[k]]; y[r] = s } }
      export let run = (n) => { const rows = 9, ptr = new Int32Array(rows + 1), col = new Int32Array(rows * n + 1), val = new Float64Array(rows * n + 1), x = new Float64Array(16), y = new Float64Array(rows)
        for (let r = 0; r <= rows; r++) ptr[r] = (r * n * (r & 1 ? 1 : 0.5)) | 0
        for (let k = 0; k < col.length; k++) { col[k] = (k * 7) & 15; val[k] = (k % 9) - 4 + 0.25 } for (let i = 0; i < 16; i++) x[i] = i * 0.5 - 3
        dot(ptr, col, val, x, y, rows); let t = 0; for (let r = 0; r < rows; r++) t = t * 1.5 + y[r]; return t }`,
    'a gather of words': `const pick = (a, idx, n) => { let s = 0; for (let i = 0; i < n; i++) s = (s * 31 + a[idx[i]]) | 0; return s }
      export let run = (n) => { const a = new Int32Array(64), idx = new Uint8Array(n + 1); for (let i = 0; i < 64; i++) a[i] = i * i - 100; for (let i = 0; i < n; i++) idx[i] = (i * 13 + 5) & 63; return pick(a, idx, n) }`,
    'a running product': `const scan = (a, n) => { let p = 1; for (let i = 0; i < n; i++) { p = p * a[i] + 0.5; a[i] = p } return p }
      export let run = (n) => { const a = new Float64Array(n + 1); for (let i = 0; i < n; i++) a[i] = 1 + (i & 3) * 0.125; return scan(a, n) + (n ? a[n - 1] : 0) }`,
  }
  for (const [name, src] of Object.entries(KERNELS)) {
    const want = oracle(src).run
    // (the rounds are the speed tier's: every leg runs it there, beside its own levels)
    for (const optimize of new Set([...levels(0, 2, 3), 'speed', ...levels({ level: 'speed', unrollRounds: false })])) {
      const got = jz(src, { optimize }).exports.run
      for (let n = 0; n <= 21; n++) is(got(n), want(n), `${name} at ${JSON.stringify(optimize)}: run(${n})`)
    }
    if (onKernel()) continue
    ok(compile(src, { optimize: 'speed', wat: true }).includes('$__round'), `${name}: a loop of it runs in rounds at speed`)
    ok(!compile(src, { optimize: { level: 'speed', unrollRounds: false }, wat: true }).includes('$__round'), `${name}: none with the pass off`)
    ok(!compile(src, { optimize: 2, wat: true }).includes('$__round') && !compile(src, { optimize: 'size', wat: true }).includes('$__round'), `${name}: none at the default level or at size`)
  }
})
