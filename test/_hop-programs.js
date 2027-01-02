// Small WAT functions around an array's forward hop, by seed: what a pass that keeps a hop's answer
// (optimize/forward-hops.js) may meet and the emitter writes rarely. Three boxes, a pointer and a global
// name four blocks of eight numbers; statements read through a hop in its three forms, copy and rebind the
// names, hand a box back from a growing store, grow, throw and rebind in calls, in arms, blocks a branch
// leaves, loops a branch goes round again and handlers. A block that moves leaves 1e9 in the one it left and
// a quarter more in each number of the one it went to, so a read through a stale answer shows in the sum.
// `held(body)` is the module of a body of one's own, `answers(ast)` what a module answers for two ways of calling it and five bit patterns of its tests.
import encodeWat from 'watr/compile'

const RUNTIME = `(memory 4) (tag $__jz_err (param f64))
  (global $heap (mut i32) (i32.const 2048)) (global $__heap_end64 (mut i64) (i64.const 262144)) (global $g (mut f64) (f64.const 0))
  (func $init (local $i i32) (local $j i32)
    (loop $l (i32.store (i32.add (i32.const 1020) (i32.mul (local.get $i) (i32.const 128))) (i32.const 8))
      (local.set $j (i32.const 0))
      (loop $m (f64.store (i32.add (i32.add (i32.const 1024) (i32.mul (local.get $i) (i32.const 128))) (i32.mul (local.get $j) (i32.const 8)))
          (f64.convert_i32_s (i32.add (i32.mul (local.get $i) (i32.const 10)) (local.get $j))))
        (br_if $m (i32.lt_s (local.tee $j (i32.add (local.get $j) (i32.const 1))) (i32.const 8))))
      (br_if $l (i32.lt_s (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 4))))
    (global.set $g (f64.reinterpret_i64 (i64.const 1024))))
  (func $__ptr_offset_fwd (param $p i32) (result i32)
    (block $x (loop $l
      (br_if $x (i32.or (i32.lt_u (local.get $p) (i32.const 8)) (i32.gt_u (local.get $p) (i32.const 262000))))
      (br_if $x (i32.ne (i32.load (i32.sub (local.get $p) (i32.const 4))) (i32.const -1)))
      (local.set $p (i32.load (i32.sub (local.get $p) (i32.const 8)))) (br $l)))
    (local.get $p))
  (func $__ptr_offset (param $b i64) (result i32) (call $__ptr_offset_fwd (i32.wrap_i64 (local.get $b))))
  (func $move (param $b i64) (result f64) (local $p i32) (local $q i32) (local $j i32)
    (local.set $p (call $__ptr_offset (local.get $b)))
    (local.set $q (i32.add (global.get $heap) (i32.const 16)))
    (if (i32.gt_u (local.get $q) (i32.const 261000)) (then (return (f64.reinterpret_i64 (local.get $b)))))
    (global.set $heap (i32.add (global.get $heap) (i32.const 96)))
    (i32.store (i32.sub (local.get $q) (i32.const 4)) (i32.const 8))
    (loop $m (f64.store (i32.add (local.get $q) (local.get $j)) (f64.add (f64.const 0.25) (f64.load (i32.add (local.get $p) (local.get $j)))))
      (f64.store (i32.add (local.get $p) (local.get $j)) (f64.const 1e9))
      (br_if $m (i32.lt_s (local.tee $j (i32.add (local.get $j) (i32.const 8))) (i32.const 64))))
    (i32.store (i32.sub (local.get $p) (i32.const 8)) (local.get $q))
    (i32.store (i32.sub (local.get $p) (i32.const 4)) (i32.const -1))
    (f64.reinterpret_i64 (i64.extend_i32_u (local.get $q))))
  (func $__arr_grow_known (param $b i64) (drop (call $move (local.get $b))))
  (func $__arr_grow (param $b i64) (result f64) (call $move (local.get $b)))
  (func $__arr_prop (param $b i64) (param $n i32) (result f64)
    (drop (call $move (local.get $b)))
    (if (i32.and (local.get $n) (i32.const 2)) (then (throw $__jz_err (f64.const 7))))
    (f64.const 1))
  (func $__arr_set_idx_ptr (param $b i64) (param $i i32) (param $v f64) (result f64) (local $x f64)
    (local.set $x (f64.reinterpret_i64 (local.get $b)))
    (if (i32.and (local.get $i) (i32.const 1)) (then (local.set $x (call $move (local.get $b)))))
    (f64.store (i32.add (call $__ptr_offset (i64.reinterpret_f64 (local.get $x))) (i32.mul (local.get $i) (i32.const 8))) (local.get $v))
    (local.get $x))
  (func $user (param $b i64) (drop (call $move (local.get $b))))
  (func $pure)
  (func $rebind (param $b i64) (global.set $g (f64.reinterpret_i64 (local.get $b))))
  (func $throws (param $n i32) (if (i32.and (local.get $n) (i32.const 1)) (then (throw $__jz_err (f64.const 3)))))`

/** The module of seed `seed`, its function under test `$f`. */
export const program = (seed) => {
  let s = Math.imul(seed, 2654435761) >>> 0 || 1
  const r = (k) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % k }
  const pick = (...of) => of[r(of.length)], run = (...of) => pick(...of)()
  const BOX = ['$a', '$b', '$c'], get = (x) => `(local.get ${x})`, set = (x, v) => `(local.set ${x} ${v})`
  const i32 = (k) => `(i32.const ${k})`, bits = (x) => `(i64.reinterpret_f64 ${x})`, wrap = (x) => `(i32.wrap_i64 ${bits(x)})`
  const labels = []
  let made = 0, depth = 0

  const box = () => r(7) ? get(pick(...BOX)) : '(global.get $g)'
  const teed = () => get(`$o${r(2)}`)
  const hop = (raw, off) => `(if (result i32) (i32.eq (i32.load (i32.sub ${off ? `(local.tee ${off} ${raw})` : raw} ${i32(4)})) ${i32(-1)})
    (then (call $__ptr_offset_fwd ${off ? get(off) : raw})) (else ${off ? get(off) : raw}))`
  // a read of an element of the array `x` names, or any: through the call, or the hop in line, its pointer teed or not
  const read = (x = null) => {
    if (!x && r(12) === 0) return `(f64.load offset=8 (call $__ptr_offset_fwd ${teed()}))`
    const from = x ?? box(), raw = x || r(4) ? wrap(from) : get(pick('$p', '$o0'))
    return `(f64.load offset=${8 * r(4)} ${run(() => `(call $__ptr_offset ${bits(from)})`, () => hop(raw, `$o${r(2)}`), () => hop(raw), () => hop(raw))})`
  }
  const sum = (e) => set('$s', `(f64.add (f64.mul ${get('$s')} (f64.const 1.0009765625)) ${e})`)
  const name = () => run(
    () => set(pick(...BOX), box()), () => set(pick(...BOX), box()), () => set('$p', wrap(box())), () => set('$p', teed()),
    () => set(pick(...BOX), `(f64.reinterpret_i64 (i64.extend_i32_u ${i32(1024 + 128 * r(4))}))`), () => `(global.set $g ${box()})`)
  // a growing store, the box it hands back written to the name it was given, through a copy, or to another
  const store = () => {
    const x = pick(...BOX), to = r(3) ? x : pick(...BOX), by = pick(...BOX)
    const at = r(6) ? i32(r(8)) : `(block (result i32) ${set(x, box())} ${i32(r(8))})`
    const call = `(call $__arr_set_idx_ptr ${bits(get(x))} ${at} (f64.const ${r(9)}))`
    return r(2) ? set(to, call) : `${set(by, call)} ${set(to, get(by))}`
  }
  const call = () => run(store, store,
    () => `(call $__arr_grow_known ${bits(box())})`, () => set(pick(...BOX), `(call $__arr_grow ${bits(box())})`),
    () => `(drop (call $__arr_prop ${bits(box())} ${get('$n')}))`, () => `(call $user ${bits(box())})`, () => '(call $pure)', () => `(call $rebind ${bits(box())})`,
    // (a name given another array over a move, and its own back)
    () => { const x = pick(...BOX); return `${set('$t', get(x))} ${set(x, box())} ${store()} ${sum(read())} ${set(x, get('$t'))}` },
    () => set('$z', r(3) ? get(pick(...BOX)) : '(f64.const 0)'))
  const test = () => run(() => `(i32.and ${get('$n')} ${i32(1)})`, () => `(i32.eq ${get('$n')} ${i32(r(4))})`, () => `(i32.and (i32.shr_u ${get('$n')} ${i32(r(3))}) ${i32(1)})`)
  const jump = () => labels.length ? `(br_if ${pick(...labels)} ${test()})` : ''
  const table = () => labels.length > 1 ? `(if ${test()} (then (br_table ${pick(...labels)} ${pick(...labels)} (i32.and ${get('$n')} ${i32(1)}))))` : ''
  const body = () => Array.from({ length: 1 + r(3) }, stmt).join('\n')
  const nest = () => run(
    () => `(if ${test()} (then ${body()})${r(2) ? ` (else ${body()})` : ''})`,
    () => `(if ${test()} (then ${body()}) (else ${body()}))`,
    () => sum(`(if (result f64) ${test()} (then ${read()}) (else ${read()}))`),
    () => { const b = `$b${made++}`; labels.push(b); const t = `(block ${b} ${body()} ${table()})`; labels.pop(); return t },
    ...Array(made < 7 ? 3 : 0).fill(() => {
      const k = made++, [x, l, i] = [`$x${k}`, `$l${k}`, `$i${k}`]
      const ahead = body()
      labels.push(x, l)
      const round = `${set('$fuel', `(i32.sub ${get('$fuel')} ${i32(1)})`)} (if (i32.le_s ${get('$fuel')} ${i32(0)}) (then (return ${get('$s')})))
        ${r(2) ? `(br_if ${x} (i32.eqz ${get(i)}))` : ''} ${body()}
        ${set(i, `(i32.sub ${get(i)} ${i32(1)})`)} (br_if ${l} (i32.gt_s ${get(i)} ${i32(0)}))`
      labels.length -= 2
      return `${ahead} ${set(i, i32(1 + r(3)))} (block ${x} (loop ${l} ${round}))`
    }),
    () => { const c = `$c${made++}`; labels.push(c); const t = `(block ${c} (try_table (catch_all ${c}) ${body()} (call $throws ${get('$n')}) ${body()}) ${jump()} ${body()})`; labels.pop(); return t },
    () => { const c = `$c${made++}`; return `(block $d${c.slice(1)} (block ${c} (result f64) (try_table (catch $__jz_err ${c}) ${body()} (call $throws ${get('$n')}) ${body()}) (br $d${c.slice(1)}))
      (local.set $t) ${body()})` })
  function stmt() {
    const k = r(depth > 4 ? 10 : 17)
    if (k < 3) return sum(read())
    if (k === 3) return `(if (f64.ne ${get('$z')} (f64.const 0)) (then ${sum(read(get('$z')))}))`
    if (k === 4) return sum(`(f64.add ${read()} ${read()})`)
    if (k < 7) return k === 5 ? name() : call()
    if (k === 7) return jump()
    if (k < 10) return k === 8 ? call() : set('$n', `(i32.add (i32.mul ${get('$n')} ${i32(5)}) ${i32(3)})`)
    depth++
    const t = nest()
    depth--
    return t
  }
  const text = Array.from({ length: 4 + r(4) }, stmt).join('\n')
  return held(text, Array.from({ length: made }, (_, i) => `$i${i}`))
}

/** The module whose `$f` runs `body`, `counters` the locals of its loops. */
export const held = (body, counters = []) => `(module ${RUNTIME}
  (func $f (param $a f64) (param $b f64) (param $n i32) (result f64) (local $c f64) (local $t f64) (local $z f64) (local $s f64)
    (local $p i32) (local $o0 i32) (local $o1 i32) (local $fuel i32) ${counters.map(i => `(local ${i} i32)`).join(' ')}
    (local.set $c (f64.reinterpret_i64 (i64.const 1280))) (local.set $p (i32.const 1408))
    (local.set $o0 (i32.const 1024)) (local.set $o1 (i32.const 1152)) (local.set $fuel (i32.const 60))
    ${body} (local.get $s))
  (func (export "run") (param $x i32) (param $n i32) (result f64) (call $init)
    (call $f (f64.reinterpret_i64 (i64.const 1024)) (f64.reinterpret_i64 (i64.extend_i32_u (local.get $x))) (local.get $n))))`

export const answers = (ast) => {
  const mod = new WebAssembly.Module(encodeWat(ast)), out = []
  for (const x of [1024, 1152]) for (const n of [0, 1, 2, 3, 6]) {
    try { out.push(new WebAssembly.Instance(mod).exports.run(x, n)) } catch (e) { out.push(e.constructor.name) }
  }
  return out.join()
}
