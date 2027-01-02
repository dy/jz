// A receiver a loop never rebinds asks whether its block moved once before the
// loop and again after each of the runtime's cold calls in it that may move a
// block, a push's growth among them (optimize/forward-hops.js), not at every
// read; a loop that calls the program's own code keeps its hops. Each case here
// moves the block under the loop, by a push the loop makes into the array it
// reads, a call that grows or shifts it, a loop around, or a handler, and
// agrees with the host at every tier.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onKernel } from './_matrix.js'
import parseWat from 'watr/parse'
import { funcWat, oracle, wat, jz } from './util.js'
import { program, held, answers } from './_hop-programs.js'
import { hoistForwardHops } from '../src/optimize/forward-hops.js'
import { solveEffects } from '../src/optimize/effects.js'

const agrees = (src, label, args = []) => {
  const want = oracle(src).f(...args)
  for (const optimize of levels(0, 2, 3, 'speed', 'size')) is(jz(src, { optimize }).exports.f(...args), want, `${label} at ${optimize}`)
}

test('forward hops: a block moved under the loop is followed', () => {
  agrees(`const app = (dst, src, from, to) => { for (let k = from; k < to; k++) dst.push(src[k * 2], src[k * 2 + 1]) }
    export let f = () => { const a = [1, 2, 3, 4]; app(a, a, 0, 12); return a.length + ':' + a.join(',') }`, 'a push into the array the loop reads')
  agrees(`export let f = () => { const xs = [1, 2, 3, 4]; const grow = () => { for (let j = 0; j < 7; j++) xs.push(j) }
    let s = 0; for (let i = 0; i < 30; i++) { s += xs[i] * (i + 1); if (i % 4 === 0) grow() } return s + ':' + xs.length }`, 'a call growing the array read')
  agrees(`export let f = () => { const xs = []; for (let i = 0; i < 40; i++) xs.push(i); const cut = () => { xs.shift(); return 1 }
    let s = 0; for (let i = 0; i < 20; i++) s += xs[i] * cut(); return s + ':' + xs.length }`, 'a call shifting the array read')
  agrees(`export let f = () => { const polys = [[1, 2], [3, 4, 5]]; let s = 0
    for (let r = 0; r < 4; r++) { const p = polys[r % 2]; for (let i = 0; i < p.length; i++) { s += p[i]; if (i === 1) p.push(r) } }
    return s + ':' + polys[0].length + ':' + polys[1].length }`, 'nested loops, the inner growing what it reads')
  agrees(`export let f = (n) => { const xs = [1, 2, 3]; let v = n > 0 ? xs : n; let s = 0
    for (let i = 0; i < 3; i++) { if (Array.isArray(v)) s += v[i]; xs.push(i) } return s + ':' + xs.length }`, 'a receiver that is no array', [0])
  agrees(`export let f = (n) => { const xs = [1, 2, 3]; let v = n > 0 ? xs : n; let s = 0
    for (let i = 0; i < 3; i++) { if (Array.isArray(v)) s += v[i]; xs.push(i) } return s + ':' + xs.length }`, 'the same receiver an array', [1])
  agrees(`export let f = () => { const xs = [1, 2, 3, 4]; let s = 0
    const g = (i) => { for (let j = 0; j < 9; j++) xs.push(j); if (i % 2) throw new Error('x'); return i }
    for (let i = 0; i < 8; i++) { try { s += g(i) } catch (e) { s += xs[i + 4] } s += xs[i] } return s + ':' + xs.length }`, 'a handler reading what the call moved')
})

// The kernel: a helper appending a range of one array to another.
test('forward hops: a source read while pushing asks before the loop', () => {
  if (onKernel()) return  // kernel WAT shape differs; the in-process leg owns shape checks
  const src = `const app = (dst, src, from, to) => { for (let k = from; k < to; k++) dst.push(src[k * 2], src[k * 2 + 1]) }
    const s = []; for (let i = 0; i < 24; i++) s.push(i * 0.5, -i)
    export let f = (n) => { const a = []; app(a, s, 0, n); app(a, s, 2, n); return a.length + a[5] }`
  const body = funcWat(wat(src, { optimize: 'speed' }), 'app')
  ok(/\$__fh\d+/.test(body), 'the hop is a local of the loop')
  // a hop: `(if (result i32) (i32.eq (i32.load A) (i32.const -1)) (then (call $__ptr_offset_fwd …)) …)`
  const isHop = n => n[0] === 'if' && Array.isArray(n[2]) && n[2][0] === 'i32.eq' && Array.isArray(n[2][1]) && n[2][1][0] === 'i32.load' &&
    Array.isArray(n[2][2]) && n[2][2][0] === 'i32.const' && Number(n[2][2][1]) === -1
  const find = (n, pred, out = []) => { if (Array.isArray(n)) { if (pred(n)) out.push(n); for (let i = 1; i < n.length; i++) find(n[i], pred, out) } return out }
  const innermost = find(parseWat(body), n => n[0] === 'loop' && find(n.slice(1), m => m[0] === 'loop').length === 0)
  ok(innermost.length > 0, 'the function keeps its loop')
  for (const l of innermost) is(find(l, isHop).length, 0, `no hop inside ${l[1]}`)
  const want = oracle(src).f(20)
  for (const optimize of levels(2, 'speed', 'size')) is(jz(src, { optimize }).exports.f(20), want, `f(20) at ${optimize}`)
})

// A closure's loop over a list of tables it never stores to or calls out of: the hop of the list is
// resolved once before the loop. The loop-invariant hoist took the chase alone out of the hop's arm
// (`__ptr_offset_fwd`, the cold path), which left the hop's test, a header load and a select, in the
// loop at every read, in a shape this pass no longer knew (decode-dsd's stage-1 filter, twice a round).
test('forward hops: a hop the loop-invariant hoist meets first is resolved whole before the loop', () => {
  if (onKernel()) return  // kernel WAT shape differs; the in-process leg owns shape checks
  const src = `const channel = (tables, n) => {
      let pos = 0
      return {
        push (b) {
          let s = 0
          for (let i = 0; i < n; i++) s += tables[i][(b + i * 7 + pos) & 255]
          pos = (pos + 1) & 255
          return s
        }
      }
    }
    export let f = (rounds) => {
      const tables = []
      for (let k = 0; k < 6; k++) { const t = new Float32Array(256); for (let j = 0; j < 256; j++) t[j] = (j * (k + 3)) % 17 - 8; tables.push(t) }
      const ch = channel(tables, tables.length)
      let h = 0
      for (let r = 0; r < rounds; r++) h += ch.push(r)
      return h
    }`
  for (const n of [0, 1, 9, 500]) agrees(src, `f(${n})`, [n])
  // every loop reading the tables (an f32 element) asks no hop: no forward word's test in it
  const text = wat(src, { optimize: 'speed' }), loops = []
  for (let at = text.indexOf('(loop'); at >= 0; at = text.indexOf('(loop', at + 1)) {
    let d = 0, e = at
    do { const c = text[e++]; if (c === '(') d++; else if (c === ')') d-- } while (d && e < text.length)
    loops.push(text.slice(at, e))
  }
  const reads = loops.filter(l => /f32\.load/.test(l))
  ok(reads.length > 0, 'the tables are read in a loop')
  for (const l of reads) ok(!/i32\.const -1\b/.test(l), 'no forward word is tested in the loop')
})

// The immutable-update step (emit-assign.js tryStructInlineReplaceStore writes
// each record into the cells it had) with a push on a rare path into a module
// array: the push allocates and escapes, so the loop keeps the compaction of
// what it keeps (optimize/loop-compact.js), whose site forwards every root it
// reads and re-enters the loop past the set before it.
test('forward hops: a loop that compacts asks for its receiver\'s hop as the compaction re-enters it', () => {
  const src = `const init = () => { const ps = []; let s = 0x1234abcd | 0
      for (let i = 0; i < 64; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5
        const vx = ((s >>> 4) & 15) - 8, vy = ((s >>> 8) & 15) - 8
        ps.push({ x: (s >>> 12) & 1023, y: (s >>> 20) & 1023, vx: (vx === 0 ? 1 : vx) | 0, vy: (vy === 0 ? 1 : vy) | 0 }) }
      return ps }
    const log = []
    const step = (ps) => { let sum = 0
      for (let it = 0; it < 8; it++) for (let i = 0; i < 64; i++) {
        const p = ps[i]
        const nx = (p.x + p.vx) | 0, ny = (p.y + p.vy) | 0
        const hitX = nx < 0 || nx > 1023, hitY = ny < 0 || ny > 1023
        const x = hitX ? p.x : nx, y = hitY ? p.y : ny
        const vx = hitX ? -p.vx | 0 : p.vx, vy = hitY ? -p.vy | 0 : p.vy
        ps[i] = { x: x, y: y, vx: vx, vy: vy }
        sum = (sum + x + Math.imul(y, 31)) | 0
        if ((sum & 4095) === 7) log.push([it, i]) }
      return sum + log.length }
    export let main = () => step(init())`
  const want = oracle(src).main()
  for (const optimize of levels(0, 2, 3, 'speed', 'size')) is(jz(src, { optimize }).exports.main(), want, `main() at ${optimize}`)
  if (onKernel()) return  // kernel WAT shape differs; the in-process leg owns shape checks
  // before watr, which inlines the step into the export; the compaction is the JS host's
  // (module/core/stub-log.js compactOn), so the shape is read there
  const body = funcWat(wat(src, { optimize: { level: 'speed', watr: false }, host: 'js' }), 'step')
  ok(/call \$__gc_begin/.test(body), 'the loop compacts what its rare arm keeps')
  ok(/\$__fh\d+/.test(body), 'the hop is a local of the loop')
  const isHop = n => n[0] === 'if' && Array.isArray(n[2]) && n[2][0] === 'i32.eq' && Array.isArray(n[2][1]) && n[2][1][0] === 'i32.load' &&
    Array.isArray(n[2][2]) && n[2][2][0] === 'i32.const' && Number(n[2][2][1]) === -1
  const find = (n, pred, out = []) => { if (Array.isArray(n)) { if (pred(n)) out.push(n); for (let i = 1; i < n.length; i++) find(n[i], pred, out) } return out }
  const loops = find(parseWat(body), n => n[0] === 'loop' && find(n.slice(1), m => m[0] === 'loop').length === 0)
  ok(loops.length > 0, 'the step keeps its loop')
  for (const l of loops) is(find(l, isHop).length, 0, `no hop inside ${l[1]}`)
})

// A hop is asked once between calls that may move a block: the first tees its
// answer, a later one of the receiver on every path after it reads the local.
test('forward hops: a receiver asks once between calls that may move its block', () => {
  agrees(`let q = [1, 2, 3, 4]
    const fs = [(n) => { for (let j = 0; j < n; j++) q.push(j) }, (n) => { q = [9, 8, 7, 6, 5] }, (n) => n]
    export let f = () => { let s = 0
      for (let i = 0; i < 9; i++) { const a = q[i % 4], b = q[(i + 1) % 4]; fs[i % 3](5); s += a * 10 + b + q[i % 3] }
      return s + ':' + q.length }`, 'an indirect call moving and rebinding the global between reads')
  agrees(`let q = [1, 2, 3, 4]
    const grow = () => { for (let j = 0; j < 9; j++) q.push(j) }
    export let f = (n) => { let s = q[0]; if (n > 0) { s += q[1]; grow() } else s += q[2]; s += q[3] * 2; grow(); return s + q[4] + ':' + q.length }`, 'an arm that moves it', [1])
  agrees(`let q = [1, 2, 3, 4]
    const swap = () => { q = [5, 6, 7, 8] }
    export let f = (n) => { const a = q[0]; if (n) swap(); return a + q[1] }`, 'a call that rebinds the global and moves nothing', [1])
  agrees(`export let f = () => { const xs = [1, 2, 3, 4]; let s = 0
    const g = () => { for (let j = 0; j < 9; j++) xs.push(j); throw new Error('x') }
    s += xs[0]; try { s += xs[1]; g() } catch (e) { s += xs[2] } return s + xs[3] + ':' + xs.length }`, 'a handler reached from past a move')
  if (onKernel()) return  // kernel WAT shape differs; the in-process leg owns shape checks
  const src = `let q = []
    const run = () => { let i = 0, s = 0; while (i < q.length) { const h = q[i], a = q[i + 1], b = q[i + 2]; i += 3; s += h(a, b) } return s }
    export let f = (n) => { for (let k = 0; k < n; k++) q.push((a, b) => a + b, k, 1); return run() }`
  const body = funcWat(wat(src, { optimize: { level: 'speed', watr: false }, host: 'js' }), 'run')
  const isHop = n => n[0] === 'if' && Array.isArray(n[2]) && n[2][0] === 'i32.eq' && Array.isArray(n[2][1]) && n[2][1][0] === 'i32.load' &&
    Array.isArray(n[2][2]) && n[2][2][0] === 'i32.const' && Number(n[2][2][1]) === -1
  const find = (n, pred, out = []) => { if (Array.isArray(n)) { if (pred(n)) out.push(n); for (let i = 1; i < n.length; i++) find(n[i], pred, out) } return out }
  // (the loop a release opens again stands around the function's own: what `h` answers may be text, which `s +=` joins)
  const loops = find(parseWat(body), n => n[0] === 'loop').filter(l => find(l, n => n[0] === 'loop').length === 1)
  is(loops.length, 1, 'the function keeps its loop')
  is(find(loops[0], isHop).length, 1, 'one hop a pass, four reads')
  ok(/call_indirect/.test(body), 'the job is called through the table')
  const want = oracle(src).f(40)
  for (const optimize of levels(2, 'speed', 'size')) is(jz(src, { optimize }).exports.f(40), want, `f(40) at ${optimize}`)
})

// A walk calling a field read over records of several shapes: a shape outside the known ones
// reads by the key's hash (`__dyn_get_expr_t_h`), whose only store is a built string's hash cell
// (`__str_hash`, a memo of code units that never change), which moves no block. The walk asks
// for its list's hop once, before the loop, where it asked at every element.
test('forward hops: a walk calling a dynamic read asks before the loop', () => {
  const src = `const timeOf = (e) => { if (e.cancelTime !== undefined) return e.cancelTime; if (e.endTime !== undefined) return e.endTime; return e.startTime }
    class List {
      constructor() { this.events = [] }
      add(e) { this.events.push(e) }
      find(t) { return this.events.findIndex((e) => timeOf(e) > t) }
    }
    const list = new List()
    export let f = (n) => {
      for (let k = 0; k < n; k++) list.add(k % 3 === 0 ? { type: 'ramp', endTime: k, value: 1, insertTime: 0 } : k % 3 === 1 ? { type: 'set', startTime: k, value: 2 } : { type: 'hold', cancelTime: k })
      let s = 0
      for (let t = 0; t < n; t++) s += list.find(t + 0.5)
      return s
    }`
  agrees(src, 'the walk over three shapes', [20])
  if (onKernel()) return  // kernel WAT shape differs; the in-process leg owns shape checks
  const isHop = n => n[0] === 'if' && Array.isArray(n[2]) && n[2][0] === 'i32.eq' && Array.isArray(n[2][1]) && n[2][1][0] === 'i32.load' &&
    Array.isArray(n[2][2]) && n[2][2][0] === 'i32.const' && Number(n[2][2][1]) === -1
  const find = (n, pred, out = []) => { if (Array.isArray(n)) { if (pred(n)) out.push(n); for (let i = 1; i < n.length; i++) find(n[i], pred, out) } return out }
  for (const optimize of levels(2, 3, 'speed')) {
    const walks = find(parseWat(wat(src, { optimize })), n => n[0] === 'loop' && find(n.slice(1), m => m[0] === 'loop').length === 0 &&
      find(n.slice(1), m => m[0] === 'call' && m[1] === '$__dyn_get_expr_t_h').length > 0)
    ok(walks.length > 0, `the walk keeps its dynamic read at ${optimize}`)
    for (const l of walks) is(find(l, isHop).length, 0, `no hop inside the walk at ${optimize}`)
  }
})

// A store past the length takes the growing store, which hands its receiver back to the
// binding (module/array.js `__arr_set_idx_ptr`; `$t = __arr_set_idx_ptr($t, i, v)`, then
// `$a = $t`). The binding names the array it named, so the loop asks for its hop once and
// again after that call, where it kept the hop at every read and store: a function over an
// array and a bound it is handed proves neither in bounds.
const STORES = [
  ['a bound inside the length', `const clear = (flags, size) => { let n = 0
      for (let i = 2; i <= size; i++) if (flags[i - 1]) { n++; let k = i + i; while (k <= size) { flags[k - 1] = false; k += i } }
      return n }
    const sizes = [100, 100]
    export let f = () => { let t = 0; for (let r = 0; r < 3; r++) { const flags = new Array(100); flags.fill(true); t += clear(flags, sizes[r & 1]) } return t }`],
  ['a bound past the length: the block moves under the loop', `const fill = (xs, n) => { let s = 0; for (let k = 0; k < n; k++) { xs[k] = k * 2; s += xs[k >> 1] } return s }
    const ns = [70, 9]
    export let f = () => { const a = [], b = [5, 6, 7]; return [fill(a, ns[0]), fill(b, ns[1]), fill(b, ns[0]), a.length, b.length, a[69], b[8]].join() }`],
  ['one array under two names, the store through one moving what the other reads', `const two = (xs, ys, n) => { let s = 0; for (let k = 0; k < n; k++) { xs[k + 3] = k; s += ys[k] } return s }
    const ns = [40]
    export let f = () => { const a = [1, 2, 3]; return two(a, a, ns[0]) + ':' + a.length }`],
  ['a binding given another array in the loop', `const swap = (xs, other, n) => { let s = 0
      for (let k = 0; k < n; k++) { xs[k] = k + 1; s += xs[k]; if (k === 4) xs = other }
      return s + ':' + xs.length }
    const ns = [12]
    export let f = () => { const a = [], b = [9, 9]; return swap(a, b, ns[0]) + ':' + a.length + ':' + b.length + ':' + b.join('') }`],
  ['holes left by a store far past the end', `const far = (xs, n) => { let holes = 0; for (let k = 0; k < n; k++) { xs[k * 3] = k; if (xs[k * 3 - 1] === undefined) holes++ } return holes + ':' + xs.length }
    const ns = [15]
    export let f = () => far([], ns[0])`],
  ['a step the function is handed, whole: every key an index', `const put = (xs, n, step) => { let s = 0; for (let k = 0; k < n; k += step) { xs[k] = k + 1; s += xs[k] } return s + ':' + xs.length }
    const steps = [1, 2]
    export let f = () => [put([], 40, steps[0]), put([7], 40, steps[1])].join()`],
  ['a step of a half: every other key a property of its string', `const put = (xs, n, step) => { let s = 0; for (let k = 0; k < n; k += step) { xs[k] = k + 1; s += xs[k] } return s + ':' + xs.length + ':' + xs[1.5] + ':' + xs['2.5'] }
    const steps = [0.5]
    export let f = () => put([], 12, steps[0])`],
  ['a method handed the array and its bound', `class S {
      work() { const flags = new Array(100); flags.fill(true); return this.sieve(flags, 100) }
      sieve(flags, size) { let n = 0; for (let i = 2; i <= size; i++) { if (flags[i - 1]) { n++; let k = i + i; while (k <= size) { flags[k - 1] = false; k += i } } } return n }
    }
    const s = new S()
    export let f = () => s.work() + s.work()`],
  ['a method handed a step it cannot know whole', `class S {
      work(step) { const flags = new Array(100); flags.fill(true); return this.sieve(flags, 100, step) }
      sieve(flags, size, step) { let n = 0; for (let i = 2; i <= size; i++) { if (flags[i - 1]) { n++; let k = i + i; while (k <= size) { flags[k - 1] = false; k += i * step } } } return n }
    }
    const s = new S()
    export let f = (step) => s.work(step) + s.work(step * 2)`, [0.5]],
]
test('forward hops: a store past the length hands its receiver back, and the loop follows the block', () => {
  for (const [label, src, args] of STORES) agrees(src, label, args)
})

test('forward hops: a loop that stores by an index it cannot bound asks before the loop', () => {
  if (onKernel()) return  // kernel WAT shape differs; the in-process leg owns shape checks
  // a hop's test, of the value form or the statement's: `(i32.eq (i32.load A) (i32.const -1))`
  const isTest = c => Array.isArray(c) && c[0] === 'i32.eq' && Array.isArray(c[1]) && c[1][0] === 'i32.load' && Array.isArray(c[2]) && c[2][0] === 'i32.const' && Number(c[2][1]) === -1
  const isHop = n => n[0] === 'if' && (isTest(n[1]) || isTest(n[2]))
  const find = (n, pred, out = []) => { if (Array.isArray(n)) { if (pred(n)) out.push(n); for (let i = 1; i < n.length; i++) find(n[i], pred, out) } return out }
  // the loops of the program's own functions, the helper spliced into `f` or a function of its own
  const loopsOf = (src) => find(parseWat(wat(src, { optimize: 2 })), n => n[0] === 'func' && typeof n[1] === 'string' && !n[1].startsWith('$__')).flatMap(fn => find(fn, n => n[0] === 'loop'))
  // the innermost loops that store an element: the scan's clearing loop
  const storing = loopsOf(STORES[0][1]).filter(l => find(l.slice(1), m => m[0] === 'loop').length === 0 && find(l, m => m[0] === 'f64.store').length > 0)
  ok(storing.length > 0, 'the clearing loops are there')
  for (const l of storing) is(find(l, isHop).length, 0, `no hop inside ${l[1]}`)
  // a binding the loop gives another array is written: its loop asks at each pass
  ok(loopsOf(STORES[3][1]).some(l => find(l, isHop).length > 0), 'a binding given another array keeps its hop inside')
  // the store under a Number hands its receiver back as the index store does: the method's clearing
  // loops, each version of them (the scan around one asks once for the copy the clearing loop reads).
  // The step is the export's argument: a method whose step is whole by what its one caller hands it
  // stores by an index, and has no such store.
  const numbered = find(parseWat(wat(STORES[8][1], { optimize: 2 })), n => n[0] === 'loop' && find(n.slice(1), m => m[0] === 'loop').length === 0 &&
    find(n, m => m[0] === 'call' && m[1] === '$__arr_set_num').length > 0)
  ok(numbered.length > 0, 'the store under a Number is there')
  for (const l of numbered) is(find(l, isHop).length, 0, `no hop inside ${l[1]}`)
})

// A partition over a plain array: the scans `while (a[i] < p) i++` stop within a few elements,
// each entered once a pass of the loop around it, and the indices come off a stack array, so
// each loop has a copy for indices that are integers (optimize/specialize.js). The array is
// never missing where the function reads it (compile/emit-func.js `presentArrays`): its hop
// is asked bare ahead of each scan, in each copy as in the loop as written: the bounds test a
// receiver that may hold no array needs, paid each pass of the loop around, is the cost of the
// set in so short a loop (bench/quicksort's partition, the same shape).
test('forward hops: an array never missing is asked bare ahead of its loop, in every copy of the loop', () => {
  const src = `const once = (n) => {
    const a = []
    let seed = 7
    for (let k = 0; k < n; k++) { seed = (seed * 48271) % 2147483647; a.push(seed % 1000) }
    const st = []
    for (let k = 0; k < 64; k++) st.push(0)
    let top = 0
    st[top++] = 0; st[top++] = n - 1
    while (top > 0) {
      const hi = st[--top], lo = st[--top]
      if (lo >= hi) continue
      let i = lo, j = hi
      const p = a[Math.floor((lo + hi) / 2)]
      while (i <= j) {
        while (a[i] < p) i++
        while (a[j] > p) j--
        if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j-- }
      }
      if (lo < j) { st[top++] = lo; st[top++] = j }
      if (i < hi) { st[top++] = i; st[top++] = hi }
    }
    let s = 0
    for (let k = 0; k < n; k++) s = (s * 31 + a[k]) % 1000003
    return s
  }
  export let f = (n) => once(n) + ':' + once(n + 3)`
  for (const n of [0, 1, 2, 9, 300]) agrees(src, `f(${n})`, [n])
  if (onKernel()) return  // kernel WAT shape differs; the in-process leg owns shape checks
  const find = (n, pred, out = []) => { if (Array.isArray(n)) { if (pred(n)) out.push(n); for (let i = 1; i < n.length; i++) find(n[i], pred, out) } return out }
  const body = parseWat(funcWat(wat(src, { optimize: 'speed' }), 'once'))
  const isHop = n => n[0] === 'i32.eq' && n[1]?.[0] === 'i32.load' && n[2]?.[0] === 'i32.const' && Number(n[2][1]) === -1
  const sets = find(body, n => (n[0] === 'local.set' || n[0] === 'local.tee') && n[2]?.[0] === 'if' && find(n[2], isHop).length > 0)
  ok(sets.length >= 4, `the scans' hops are asked ahead of them (${sets.length})`)
  for (const s of sets) is(find(s, m => m[0] === 'global.get' && m[1] === '$__heap_end64').length, 0, `${s[1]} asks bare`)
  for (const l of find(body, n => n[0] === 'loop' && find(n, m => m[0] === 'loop').length === 1)) is(find(l, isHop).length, 0, `no hop inside ${l[1]}`)
})

// The size tier follows the forward word by a call (`__ptr_offset`): a loop that moves no block calls it
// once, ahead of the loop, where the loop-invariant hoist is off (bench/closures ran twice the operators).
test('forward hops: at the size tier a loop that moves no block asks ahead of it', () => {
  const src = `const total = (xs, n) => { let s = 0; for (let k = 0; k < n; k++) for (let i = 0; i < xs.length; i++) s = (s * 3 + xs[i]) % 9973; return s }
    const lists = [[], [1]]
    export let f = (n) => { for (let i = 0; i < n; i++) lists[0].push(i); return total(lists[0], n) + ':' + total(lists[1], n) }`
  agrees(src, 'two arrays summed', [30])
  if (onKernel()) return  // kernel WAT shape differs; the in-process leg owns shape checks
  const body = funcWat(wat(src, { optimize: 'size' }), 'total'), loop = body.indexOf('(loop')
  ok(loop > 0, 'the function keeps its loops')
  is(body.slice(0, loop).split('call $__ptr_offset').length - 1, 1, 'one call ahead of them')
  ok(!body.slice(loop).includes('call $__ptr_offset'), 'and none inside')
})

// The pass alone, on functions of the shapes it has to tell apart: each answers as it did, run as wasm.
const read = (x) => `(local.set $s (f64.add (f64.mul (local.get $s) (f64.const 3)) (f64.load offset=8 (call $__ptr_offset (i64.reinterpret_f64 ${x})))))`
const A = '(local.get $a)', B = '(local.get $b)', G = '(global.get $g)', odd = '(i32.and (local.get $n) (i32.const 1))'
const twice = (body) => `(local.set $i (i32.const 2)) (loop $l ${body} (br_if $l (local.tee $i (i32.sub (local.get $i) (i32.const 1)))))`
const SHAPES = {
  'asked in a block past a branch out of it, and again after': `(block $x (br_if $x ${odd}) ${read(A)}) ${read(A)}`,
  'rebound on the way a branch skips': `${read(A)} ${read(B)} (block $x (br_if $x ${odd}) (local.set $a ${B})) ${read(A)} ${read(B)}`,
  'rebound ahead of the branch alone': `${read(A)} ${read(B)} (block $x (local.set $t ${A}) (local.set $a ${B}) (br_if $x ${odd}) (local.set $a (local.get $t))) ${read(A)}`,
  'another array over a move, its own again by the round\'s end': twice(`${read(A)} (local.set $t ${A}) (local.set $a ${B}) (call $__arr_grow_known (i64.reinterpret_f64 ${A})) ${read(A)} (local.set $a (local.get $t))`),
  'a global a call in the loop rebinds': `${read(G)} ${twice(`${read(G)} (call $rebind (i64.reinterpret_f64 ${B}))`)}`,
  'a global a call rebinds': `(global.set $g ${A}) ${read(A)} ${read(G)} (call $rebind (i64.reinterpret_f64 ${B})) ${read(G)}`,
  'handed back by a store whose key rebound it': `(local.set $a (call $__arr_set_idx_ptr (i64.reinterpret_f64 ${A}) (block (result i32) (local.set $a ${B}) (i32.const 2)) (f64.const 5))) ${read(A)} ${read(B)}`,
  'a handler in the loop, past a call that moved the block and threw': twice(`${read(A)} (block $x (try_table (catch_all $x) (drop (call $__arr_prop (i64.reinterpret_f64 ${A}) (local.get $n))))) ${read(A)}`),
  'rebound on the way to a handler': `(local.set $c ${A}) (block $x (br_if $x (i32.and (local.get $n) (i32.const 2)))
    (try_table (catch_all $x) (local.set $a ${B}) (call $throws (local.get $n))) (return (local.get $s))) ${read('(local.get $c)')} ${read(A)}`,
}
const same = (src, label) => {
  const want = answers(parseWat(src))
  for (const holds of [true, false]) {
    const ast = parseWat(src), fns = ast.filter(n => Array.isArray(n) && n[0] === 'func')
    hoistForwardHops(fns.find(f => f[1] === '$f'), solveEffects(fns), holds)
    is(answers(ast), want, `${label}${holds ? '' : ', as the size tier asks'}`)
  }
}
test('forward hops: a name stands for its array alone, whatever way the code came', () => {
  for (const [label, body] of Object.entries(SHAPES)) same(held(body, ['$i']), label)
})
test('forward hops: generated functions answer as they did', () => {
  for (let seed = 1; seed <= 150; seed++) same(program(seed), `seed ${seed}`)
})
