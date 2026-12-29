// A call releases what it did not keep. The frame census (compile/analyze/
// frame-effects.js) proves a function keeps nothing it allocates or is handed;
// such a frame restores the heap pointer at return (optimize/arena-rewind.js),
// and the host rewinds the argument copies it made for the call (`jz:release`,
// interop.js). Void results, writes to numeric module bindings and calls
// through a binding the summary resolves to closures stay inside that proof;
// whatever a call may keep keeps the memory it lives in. `memory.used` reads
// the heap above the mark `memory.reset()` returns to.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { levels, onWasi, ownedLevels } from './_matrix.js'
import { oracle, jz, compile } from './util.js'
import { codecOf } from '../interop.js'

const CALLS = 2000
// Heap growth over CALLS calls of `call`, after one call to settle first-call state.
const growth = (memory, call) => { call(); const u0 = memory.used; for (let i = 0; i < CALLS; i++) call(); return memory.used - u0 }

test('call release: old boxed results release inner scratch without a reachability walk', () => {
  const source = `const kept=[{value:7},{value:9}];
    function lookup(n){const scratch=new Float64Array(128);scratch[0]=n;
      return n<0?{value:scratch[0]}:kept[scratch[0]&1]}
    export function run(n){const a=lookup(n),b=lookup(n+1),c=lookup(n+2);
      return new Float64Array([a.value+b.value+c.value])}`
  for(const level of ownedLevels(0,1,2,3,'size')) {
    const {exports,memory}=jz(source,{optimize:{level,sourceInline:false,arenaReach:false,arenaRewind:true}})
    const want=oracle(source), held=[]
    for(const n of [0,0,7,-4,2,0]) {
      const start=memory.used, result=exports.run(n)
      held.push([result,Array.from(want.run(n))])
      is(Array.from(result),held.at(-1)[1],`result O${level}, ${n}`)
      if(n>=0)is(memory.used-start,24,`only the returned typed view survives O${level}, ${n}`)
      for(const [view,expected]of held)is(Array.from(view),expected,`retained view O${level}, ${n}`)
    }
  }
})

test('call release: memory.used reads the heap the calls and the host keep', () => {
  const { exports, memory } = jz(`let kept = []
    export let keep = (n) => { kept.push(new Float64Array(n)); return kept.length }`)
  is(memory.used, 0, 'nothing kept at the start')
  exports.keep(16)
  ok(memory.used >= 16 * 8, 'a kept array counts')
  memory.Float32Array(new Float32Array(64))
  ok(memory.used >= 16 * 8 + 64 * 4, 'a buffer the host made counts')
  memory.reset()
  is(memory.used, 0, 'a reset returns it to 0')
})

// The arm the test takes leaves the function: what stands after it never runs, and a store in it is no
// escape. Read as one the emitter had no instruction for, it kept all each call made: 2,352 bytes a call
// of a helper, and the watr case in 36 MB for 4.5 (1.25 to 1.39 of its time on x64) once the handlers of
// its table were functions of their own.
test('call release: what stands after an arm that leaves, its test settled, holds nothing', () => {
  const once = (use) => `export let once = (k) => {
      const out = []
      for (let i = 0; i < 32; i++) { const n = [i, i + 1, i + 2]; ${use}; out.push(n.length) }
      let h = k
      for (let i = 0; i < out.length; i++) h = (h * 31 + out[i]) | 0
      return h }`
  const sources = {
    'a helper': `const put = (n, out) => { if (out) { out.push(n.pop()); return } n.push(n.pop()) }
      ${once('put(n, out)')}`,
    'both arms leave': `const put = (n, out, c) => { if (c) { out.push(n.pop()); return } else { out.push(n.pop() + 1); return } n.push(n.pop()) }
      ${once('put(n, out, i & 1)')}`,
    'a throw': `const put = (n, out) => { if (!out) { out = n; throw 1; n.push(n.pop()) } out.push(n.pop()) }
      ${once('put(n, out)')}`,
    'the handlers of a table': `const enc = (v, out) => { if (out) { out.push(v & 127); return } return [v & 127] }
      const H = {
        a: (n, out) => { if (out) { enc(n.pop(), out); return } return enc(n.pop()) },
        b: (n, out) => { if (out) { enc(n.pop() + 1, out); return } return enc(n.pop() + 1) } }
      const keys = ['a', 'b']
      ${once('H[keys[i & 1]](n, out)')}`,
  }
  for (const [name, src] of Object.entries(sources)) for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { exports, memory } = jz(src, { optimize }), want = oracle(src)
    is(exports.once(3), want.once(3), `${name}, O${optimize}`)
    is(growth(memory, () => exports.once(3)), 0, `${name}, O${optimize}: a call leaves nothing`)
  }
})

test('call release: returned closures keep their environments across later calls', () => {
  const src = `export function make(n) { return x => x + n }
    export function nested(n) { return {items:[x => x + n]} }
    export function collection(n) { return new Map([['read', x => x + n]]) }
    export function counter(n) { return () => ++n }
    export function scratch(n) { const a=new Float64Array(n); a.fill(7); return a[0] }
    export function empty() { return () => 11 }`
  for (const optimize of levels(0,1,2,3,'size')) {
    const {exports: got}=jz(src,{optimize}), want=oracle(src)
    const held=[], expected=[]
    for (const n of [4,4,0,-3,12]) {
      for (const read of [e=>e.make(n), e=>e.nested(n).items[0], e=>e.collection(n).get('read'), e=>e.counter(n), e=>e.empty()]) {
        held.push(read(got)); expected.push(read(want))
      }
      is(got.scratch(32),want.scratch(32),`O${optimize}: scratch after ${n}`)
      for(let i=0;i<held.length;i++)for(const x of [0,9,-2])
        is(held[i](x),expected[i](x),`O${optimize}: retained closure ${i}, ${x}`)
    }
  }
})

test('call release: delayed initialization establishes the used-memory baseline', () => {
  throws(() => jz(`const state = globalThis.JSON.parse('['); export const read = () => state`, { host: 'js' }), /JSON/)
  const instances = []
  for (const host of ['js', 'wasi']) for (const values of ['[]', '[3,4]', '[9]']) {
    const seeds = host === 'js' ? [values, `globalThis.JSON.parse('${values}')`] : [values]
    for (const seed of seeds) for (let repeat = 0; repeat < 2; repeat++) {
      const { exports, memory } = jz(`const state = new Float64Array(${seed}); let kept = [];
        export const read = () => state;
        export const keep = n => { kept.push(new Float64Array(n)); return kept.length }`, { host })
      const want = JSON.parse(values)
      instances.push({ exports, memory, want })
      is(memory.used, 0, `${host}: initialization is below the baseline`)
      for (let i = 0; i < 2; i++) {
        is(Array.from(exports.read()), want, 'initial state survives reads and reset')
        is(memory.used, 0, 'reading initialized storage keeps nothing new')
        exports.keep(16)
        ok(memory.used >= 128, 'a call retaining fresh storage counts')
        memory.Float64Array([5, 6, 7])
        ok(memory.used >= 152, 'host allocation counts too')
        memory.reset()
        is(memory.used, 0, 'reset returns to the same baseline')
      }
      is(Array.from(exports.read()), want, 'state remains readable after the final reset')
    }
  }
  for (const { exports, memory, want } of instances) {
    is(memory.used, 0, 'later instances do not change the baseline')
    is(Array.from(exports.read()), want, 'later instances do not change initialized state')
  }
})

for (const optimize of levels(2, 3, 'size'))
  test(`call release: a call that keeps nothing leaves the heap as it found it at ${optimize}`, () => {
    const src = `
      let elapsed = 0
      export let scale = (buf, g) => { const t = new Float32Array(buf.length); for (let i = 0; i < buf.length; i++) t[i] = buf[i] * g; buf.set(t); return buf.length }
      export let label = (s) => (s + '!').length
      export function tick(n) { const t = [n, n + 1]; elapsed += t[0] + t[1] }
      export let clock = () => elapsed
      const factory = () => (b, n) => { const t = new Float64Array(n); for (let i = 0; i < n; i++) t[i] = b[i] * 0.5; for (let i = 0; i < n; i++) b[i] = t[i] }
      const block = new Float64Array(64).fill(2)
      let proc = (b, n) => {}
      export let start = () => { proc = factory() }
      export function run(n) { proc(block, n); elapsed += n }
      export let first = () => block[0]`
    const { exports, memory } = jz(src, { optimize })
    const buf = new Float32Array(256).fill(1)
    is(growth(memory, () => exports.scale(buf, 1)), 0, `host Float32Array block at ${optimize}`)
    is(growth(memory, () => exports.label('abc')), 0, `host string at ${optimize}`)
    is(growth(memory, () => exports.tick(3)), 0, `void result, numeric module binding at ${optimize}`)
    is(exports.clock(), 7 * (CALLS + 1), `the binding kept its value at ${optimize}`)
    exports.start()
    is(growth(memory, () => exports.run(64)), 0, `a call through a resolved closure binding at ${optimize}`)
    is(exports.first(), 2 / 2 ** (CALLS + 1), `the closure's writes stayed at ${optimize}`)
  })

for (const optimize of levels(0, 2, 3, 'size'))
  test(`call release: what a call keeps stays alive and correct at ${optimize}`, () => {
    const src = `
      let hist = [], last = null, cache = null
      export let record = (buf) => { hist.push(buf[0]); last = buf; return hist.length }
      export let lastFirst = () => last[0]
      export let histSum = () => { let s = 0; for (let i = 0; i < hist.length; i++) s += hist[i]; return s }
      export let lazy = (n) => { if (cache === null) cache = new Float64Array(n); cache[0] += 1; return cache[0] }
      const make = () => { let state = null; return (x) => { if (state === null) state = [0]; state[0] += x; return state[0] } }
      let acc = (x) => 0
      export let arm = () => { acc = make() }
      export let add = (x) => acc(x)
      const grab = () => { let kept = []; return (x) => { kept.push([x]); return kept.length } }
      let g = (x) => 0
      export let armGrab = () => { g = grab() }
      export let pushed = (x) => g(x)`
    const want = oracle(src), { exports } = jz(src, { optimize })
    for (let i = 1; i <= 300; i++) {
      const a = Float64Array.of(i, 0), b = Float64Array.of(i, 0)
      is(exports.record(a), want.record(b))
    }
    is(exports.lastFirst(), want.lastFirst(), `the stored argument outlived its call at ${optimize}`)
    is(exports.histSum(), want.histSum(), `a pushed history at ${optimize}`)
    for (let i = 0; i < 300; i++) is(exports.lazy(8), want.lazy(8))
    exports.arm(); want.arm()
    for (let i = 0; i < 300; i++) is(exports.add(i), want.add(i), `closure state made on the first call at ${optimize}`)
    exports.armGrab(); want.armGrab()
    for (let i = 0; i < 300; i++) is(exports.pushed(i), want.pushed(i), `a closure keeping a fresh array per call at ${optimize}`)
  })

test('call release: a call back into the module keeps what the inner call kept', () => {
  if (onWasi()) return  // a host function calls back: the js host's
  // A zero-argument host import calls an export that keeps an array: the call
  // around it must not release what the inner call kept.
  let inst
  const src = `import { poke } from 'host'
    let kept = []
    export let keep = () => { kept.push([kept.length, 7]); return kept.length }
    export let outer = (buf) => { poke(); return buf.length }
    export let check = () => { let s = 0; for (let i = 0; i < kept.length; i++) s += kept[i][0] * 10 + kept[i][1]; return s }`
  inst = jz(src, { imports: { host: { poke: () => inst.exports.keep() } } })
  let want = 0
  for (let i = 0; i < 200; i++) { inst.exports.outer(new Float64Array(64).fill(i)); want += i * 10 + 7 }
  is(inst.exports.check(), want, 'the arrays the inner calls kept read back intact')
})

for (const optimize of levels(2, 3, 'size'))
  test(`call release: state made on the first call is kept, every later call released at ${optimize}`, () => {
    // An escape that happens at one node raises the escape flag where it runs
    // (compile/analyze/frame-effects.js sites); the frame keeps its heap only
    // on a call that raised it.
    const src = `
      let st = null
      export let smooth = (buf) => { if (!st) st = new Float64Array(2); let z = st[0]; for (let i = 0; i < buf.length; i++) { z = z * 0.9 + buf[i] * 0.1; buf[i] = z } st[0] = z; return buf.length }
      export let state = () => st[0]
      const makeLp = () => { let prev = null; return (b, n) => { if (prev === null) prev = new Float64Array(1); const t = new Float64Array(n); for (let i = 0; i < n; i++) { prev[0] = prev[0] * 0.5 + b[i] * 0.5; t[i] = prev[0] } for (let i = 0; i < n; i++) b[i] = t[i]; return prev[0] } }
      const block = new Float64Array(32).fill(1)
      let lp = (b, n) => 0
      export let arm = () => { lp = makeLp() }
      export function run(n) { return lp(block, n) }
      export let bag = (p, x) => { const s = p.state ??= new Float64Array(2); s[0] = s[0] * 0.5 + x; const t = [s[0] * 1, x * 2]; return t[0] + t[1] }`
    const want = oracle(src), { exports, memory } = jz(src, { optimize })
    const a = new Float64Array(64).fill(0.5), b = new Float64Array(64).fill(0.5)
    is(exports.smooth(a), want.smooth(b))
    is(growth(memory, () => { const x = new Float64Array(64).fill(0.5), y = new Float64Array(64).fill(0.5); is(exports.smooth(x), want.smooth(y)) }), 0, `module state at ${optimize}`)
    is(exports.state(), want.state(), `the state survived its release at ${optimize}`)
    exports.arm(); want.arm()
    is(growth(memory, () => is(exports.run(32), want.run(32))), 0, `closure state at ${optimize}`)
    const p1 = {}, p2 = {}
    is(growth(memory, () => is(exports.bag(p1, 3), want.bag(p2, 3))), 0, `state on the parameter object at ${optimize}`)
  })

for (const optimize of levels(2, 3, 'size'))
  test(`call release: a call that escapes every time keeps every call at ${optimize}`, () => {
    const src = `
      let hist = []
      export let log = (x) => { hist.push([x, x * 2]); const t = [x]; return hist.length + t.length }
      export let sum = () => { let s = 0; for (let i = 0; i < hist.length; i++) s += hist[i][0] + hist[i][1]; return s }
      let last = null
      export let keep = (n) => { const a = new Float64Array(n); a[0] = n; if (n % 3 === 0) last = a; return a[0] }
      export let lastFirst = () => last === null ? -1 : last[0]`
    const want = oracle(src), { exports, memory } = jz(src, { optimize })
    for (let i = 0; i < 200; i++) is(exports.log(i), want.log(i))
    ok(memory.used > 0, 'the history is kept')
    for (let i = 0; i < 200; i++) exports.keep(i % 7 + 3), want.keep(i % 7 + 3)
    for (let i = 0; i < 50; i++) exports.keep(4)   // released calls allocate over nothing kept
    is(exports.sum(), want.sum(), `every pushed record reads back at ${optimize}`)
    is(exports.lastFirst(), want.lastFirst(), `the array kept on an escaping call reads back at ${optimize}`)
  })

for (const optimize of levels(2, 3, 'size'))
  test(`call release: an exception past a frame keeps what escaped before it at ${optimize}`, () => {
    // The frame the throw leaves skips its epilogue; the catch assumes the flag rose.
    const src = `
      let kept = null
      const inner = (n) => { const t = new Float64Array(n); t[0] = n; if (n > 5) throw new RangeError('big'); return t[0] }
      export let outer = (n) => { kept = [n, n + 1]; try { return inner(n) } catch (e) { return -1 } }
      export let churn = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i); return a.length }
      export let read = () => kept[0] * 10 + kept[1]`
    const want = oracle(src), { exports } = jz(src, { optimize })
    is(exports.outer(9), want.outer(9))
    for (let i = 0; i < 20; i++) exports.churn(64), want.churn(64)
    is(exports.read(), want.read(), `the array stored before the throw is intact at ${optimize}`)
  })

for (const optimize of levels(2, 3, 'size'))
  test(`call release: an escape in a callback or a recursive call keeps its call at ${optimize}`, () => {
    const src = `
      const seen = []
      export let collect = (n) => { const xs = []; for (let i = 0; i < n; i++) xs.push(i); xs.forEach(x => { if (x % 5 === 0) seen.push([x, x * 3]) }); return seen.length }
      export let sum = () => { let s = 0; for (const p of seen) s += p[0] + p[1]; return s }
      let tree = null
      const grow = (d) => { const t = [d, 0]; if (d > 0) grow(d - 1); if (d === 2) tree = t; return t[0] }
      export let deep = (d) => grow(d)
      export let treeHead = () => tree === null ? -1 : tree[0] * 10 + tree[1]`
    const want = oracle(src), { exports } = jz(src, { optimize })
    for (let n = 1; n < 30; n++) { is(exports.collect(n), want.collect(n)); exports.deep(4); want.deep(4) }
    is(exports.sum(), want.sum(), `every record a callback kept reads back at ${optimize}`)
    is(exports.treeHead(), want.treeHead(), `the array a recursive call kept reads back at ${optimize}`)
  })

// A call whose arguments are all numbers leaves the host nothing to marshal
// and, where the frame releases by itself, nothing to release: it crosses as
// it is (interop.js `crossing`), with the general path's results.
for (const optimize of levels(2, 3, 'size'))
  test(`call release: a call of numbers crosses as it is, with the general path's results, at ${optimize}`, () => {
    const src = `const st = new Float64Array(8), cache = { cur: null }
      export let mix = (a, b) => { const t = new Float64Array(16); t[0] = a; t[1] = b; st[0] = t[0] * 2 + t[1]; return st[0] }
      export let none = () => { st[1]++ }
      export let count = () => st[1]
      export let pick = (n) => n > 2 ? 'three and more, a string too long to pack' : n > 1 ? [n, n] : n > 0 ? null : n < 0 ? undefined : NaN
      export let keep = (n) => { if (n > 0) cache.cur = [n, n + 1]; const t = [n, n, n]; return t.length }
      export let kept = () => cache.cur === null ? -1 : cache.cur[1]
      export let fail = (n) => { const t = [n]; if (n < 0) throw new RangeError('below zero: ' + n); return t.length }
      export let churn = (n) => { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
    const want = oracle(src), { exports, memory, instance } = jz(src, { optimize })
    // whatever is handed is a number as JS makes it one
    for (const [a, b] of [[2, 3], ['2', 3], [undefined, 1], [null, 1], [true, '0x10'], [{ valueOf: () => 7 }, [4]], [2], [2, 3, 4]])
      is(exports.mix(a, b), want.mix(a, b), `mix(${String(a)}, ${String(b)})`)
    let named = null
    try { exports.mix(1n, 2) } catch (e) { named = e }
    // (by name where the host's function is called; where `mix` is the module's own, a store nothing
    // reads dropped, the engine refuses it as it refuses `1n * 2`)
    ok(named instanceof TypeError && (exports.mix === instance.exports.mix ? /BigInt/ : /BigInt argument at param 0 of mix\(\)/).test(named.message), 'a BigInt is refused: ' + named?.message)
    is(growth(memory, () => exports.mix(1, 2)), 0, `a temporary of the call goes with it at ${optimize}`)
    is(exports.none(), undefined, 'no result'); is(exports.count(), 1)
    // a result that is no number takes the general decoding
    for (const n of [3, 2, 1, 0, -1]) is(exports.pick(n), want.pick(n), `pick(${n})`)
    // a throw is the error the module threw, and leaves no call half entered
    for (let i = 0; i < 3; i++) {
      let thrown = null
      try { exports.fail(-1 - i) } catch (e) { thrown = e }
      ok(thrown instanceof RangeError && thrown.message === 'below zero: ' + (-1 - i), 'the error the module threw: ' + thrown?.message)
      is(exports.fail(i), 1, 'the call after it returns')
    }
    const held = memory.used
    is(growth(memory, () => exports.mix(1, 2)), 0, `calls after a throw release as before at ${optimize}`)
    // what a call stored stays, what it made beside goes
    is(exports.keep(5), 3); is(exports.churn(30), 30); is(exports.kept(), 6, 'the stored pair reads back')
    is(growth(memory, () => exports.keep(0)), 0, `a call that stored nothing keeps nothing at ${optimize}`)
    is(exports.kept(), 6)
    ok(memory.used - held < 4096, `and the one that stored keeps the pair, or the call at the size tier: ${memory.used - held}`)
  })

// Four to eight numbers cross the same way, through one function whose `length` is the
// export's own (interop.js `crossing`). Past three they took the general path: the rest
// arguments and a list of lanes a call.
for (const optimize of levels(2, 3, 'size'))
  test(`call release: four to eight numbers cross as three do, at ${optimize}`, () => {
    // (each may throw: a call that allocates nothing and marks no thrown value is handed out as
    // the module's own function, the test after this one, and crosses through nothing)
    const src = `const st = new Float64Array(8)
      export let four = (a, b, c, d) => { if (a > 1e300) throw 4; st[4] = a * b + c * d; return st[4] }
      export let five = (x, c0, c1, c2, c3) => { if (x > 1e300) throw 5; st[5] = ((c3 * x + c2) * x + c1) * x + c0; return st[5] }
      export let six = (a, b, c, d, e, f) => { if (a > 1e300) throw 6; st[6] = a - b + c * d - e / f; return st[6] }
      export let seven = (a, b, c, d, e, f, g) => { if (a > 1e300) throw 7; st[7] = a + b * c + d * e + f * g; return st[7] }
      export let eight = (a, b, c, d, e, f, g, h) => { if (a > 1e300) throw 8; st[0] = a + b * c + d * e + f * g * h; return st[0] }
      export let last = (k) => st[k & 7]
      export let unread = (a, b, c, skipped, e) => { st[1] = a * b + c * e; return st[1] }
      export let pick = (a, b, c, d) => a * b + c * d > 9 ? 'a string too long to pack into its box' : a * 1 > 0 ? [a * 1, d * 1] : NaN
      export let fail = (a, b, c, d) => { const t = [a * 1]; if (d * 1 < 0) throw new RangeError('below zero: ' + (d * 1)); return t.length + b * c }`
    const want = oracle(src), { exports, memory, instance } = jz(src, { optimize })
    const names = ['four', 'five', 'six', 'seven', 'eight']
    for (const name of names) is(exports[name].length, want[name].length, `${name}.length`)
    for (const name of names) ok(exports[name] !== instance.exports[name], `${name} is called through the host's function`)
    is(exports.four(2, 3, 4, 5), 26); is(exports.last(4), 26, 'what a call stored is read by the next')
    for (const name of names) { let thrown = null; try { exports[name](1e301) } catch (e) { thrown = e } is(thrown, names.indexOf(name) + 4, `${name} throws its number`) }
    // whatever is handed is the number JS makes of it (the slots are numbers by the body's arithmetic);
    // a slot left out is undefined, one too many is not read
    const lists = [[1.5, 2, 3, 4, 5, 6, 7, 8], ['2', 3, true, null, undefined, '0x10', { valueOf: () => 7 }, [4]], [1, 2], [],
      [NaN, 1, 2, 3, 4, 5, 6, 7], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]]
    for (const name of names) for (const a of lists) is(exports[name](...a), want[name](...a.map(Number)), `${name}(${a.map(String)})`)
    // a slot the body never reads asks its argument nothing
    let asked = 0
    const probe = { valueOf: () => { asked++; return 1 } }
    is(exports.unread(1, 2, 3, probe, 5), want.unread(1, 2, 3, probe, 5), 'the unread slot is left alone')
    is(asked, 0, 'and its value is not asked')
    let named = null
    try { exports.five(1, 2, 3, 4n, 5) } catch (e) { named = e }
    ok(named instanceof TypeError && /BigInt argument at param 3 of five\(\)/.test(named.message), 'a BigInt is refused by name: ' + named?.message)
    for (const a of [[9, 9, 9, 9], [1, 1, 1, 7], [0, 0, 0, 0]]) is(exports.pick(...a), want.pick(...a), `pick(${a})`)
    for (let i = 0; i < 3; i++) {
      let thrown = null
      try { exports.fail(1, 2, 3, -1 - i) } catch (e) { thrown = e }
      ok(thrown instanceof RangeError && thrown.message === 'below zero: ' + (-1 - i), 'the error the module threw: ' + thrown?.message)
      is(exports.fail(1, 2, 3, i), want.fail(1, 2, 3, i), 'the call after it returns')
    }
    is(growth(memory, () => exports.four(1, 2, 3, 4)), 0, `a call of four keeps nothing at ${optimize}`)
  })

// An export whose call allocates nothing, marks no thrown value and leaves the module by no
// import or call through the table leaves the host nothing to enter, release, decode or count:
// where its slots are all numbers, each read, the module names it (link/sections.js rawExports,
// `raw` of jz:release), the host has the module's own function (interop.js `asItIs`), and the
// engine calls it as it calls any function of its own. What such a call keeps for the next (a
// variable of the program's, an element of a buffer the module holds) is the module's alone.
for (const optimize of levels(0, 2, 3, 'size'))
  test(`call release: an export of numbers that allocates nothing is the module's own function, at ${optimize}`, () => {
    let poked = 0
    const src = `import { poke } from 'host'
      const tab = new Float64Array(8); for (let i = 0; i < 8; i++) tab[i] = i * 1.5
      let hits = 0, phase = 0
      const fns = [x => x * 2, x => x + 1], kept = []
      export let pure = (a, b) => a * b + tab[3]
      export let trig = (x) => Math.sin(x) * 0.5 + x ** 1.5
      export let rec = (n) => { n = +n; return n < 2 ? n : rec(n - 1) + rec(n - 2) }
      export let wide = (a, b, c, d, e, f, g, h, i) => a + b * c + d * e + f * g + h * i
      export let read = () => tab[0]
      export let stores = (a) => { tab[0] = a; return a * 2 }
      export let counts = (a) => { hits++; return a + hits }
      export let throws = (a) => { if (a < 0) throw new RangeError('below zero'); return a * 2 }
      export let bails = (a) => { if (a < 0) throw 7; return a * 2 }
      export let fills = (v) => { tab.fill(v * 1); return tab[5] }
      export let tick = (inc) => { phase += inc; if (phase >= 1) phase -= 1; tab[7] = phase; return phase * 2 - 1 }
      export let grows = (a) => { kept.push(a); return kept.length }
      export let picks = (i, x) => fns[i & 1](x)
      export let asks = (a) => poke(a * 1) * 2
      export let unread = (a, skipped) => a * 2
      export let boxed = (a) => a > 0 ? 'positive' : a * 1
      export let stamp = () => performance.now() >= 0 ? 1 : 0
      // two functions that call each other, one of them allocating after its call of the other:
      // an export that reaches either reaches the allocation, whichever of them is read first
      const odd = (n) => { const r = n <= 0 ? 0 : even(n - 1); kept.push(n); return r }
      const even = (n) => n <= 0 ? 1 : odd(n - 1)
      export let odds = (n) => odd(n) + 0.5
      export let evens = (n) => even(n) + 0.25
      export let held = () => kept.length`
    const host = { poke: (x) => { poked++; return x + 1 } }
    const want = new Function('poke', src.replace(/^import.*$/m, '').replace(/export let (\w+) =/g, 'const $1 =') +
      '\nreturn { pure, trig, rec, wide, read, stores, counts, throws, bails, fills, tick, grows, picks, asks, unread, boxed, stamp, odds, evens, held }')(host.poke)
    const { exports, instance } = jz(src, { optimize, imports: { host } }), own = instance.exports
    const named = JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(new WebAssembly.Module(compile(src, { optimize, imports: { host } })), 'jz:release')[0])).raw ?? []
    // what the link names: nothing allocated, no thrown value marked, no call through the table,
    // no import reached, and nothing to decode (`boxed`) or leave unasked (`unread`); the size
    // tier names none (the list is bytes for speed: the `rawExports` switch), nor does level 0,
    // where every switch is off
    if (optimize === 'size' || optimize === 0) is(named.length, 0, `no export is named at ${optimize}`)
    else for (const name of ['pure', 'trig', 'rec', 'wide', 'read', 'stores', 'counts', 'tick']) ok(named.includes(name), `${name} is named at ${optimize}`)
    for (const name of ['throws', 'bails', 'grows', 'picks', 'asks', 'stamp', 'odds', 'evens', 'unread', 'boxed']) ok(!named.includes(name), `${name} is not named at ${optimize}`)
    // what the host is handed: those named
    for (const name of Object.keys(want)) is(exports[name] === own[name], named.includes(name), `${name}: ${named.includes(name) ? "the module's own function" : "called through the host's function"} at ${optimize}`)
    const near = (a, b) => Object.is(a, b) || Math.abs(a - b) <= 1e-12 * Math.abs(b)
    for (const [a, b] of [[2, 3], ['2', 3], [undefined, 1], [null, 1], [true, '0x10'], [{ valueOf: () => 7 }, [4]], [2], [NaN, 2]])
      is(exports.pure(a, b), want.pure(Number(a), Number(b)), `pure(${String(a)}, ${String(b)})`)
    for (const x of [0.3, -2.5, 1e9, NaN]) ok(near(exports.trig(x), want.trig(x)), `trig(${x}): ${exports.trig(x)} and ${want.trig(x)}`)
    is(exports.rec(15), want.rec(15)); is(exports.wide(1, 2, 3, 4, 5, 6, 7, 8, 9), want.wide(1, 2, 3, 4, 5, 6, 7, 8, 9))
    is(exports.stores(4.5), want.stores(4.5)); is(exports.read(), want.read(), 'the store is read by the next call')
    is(exports.counts(1), want.counts(1)); is(exports.counts(1), want.counts(1))
    for (let i = 0; i < 9; i++) is(exports.tick(0.3), want.tick(0.3), `tick ${i}`)
    for (let i = 0; i < 40; i++) is(exports.grows(i), want.grows(i), `grows ${i}`)
    is(exports.fills(2.5), want.fills(2.5)); is(exports.picks(1, 5), want.picks(1, 5)); is(exports.asks(3), want.asks(3)); is(poked, 2, 'the import ran once a side')
    is(exports.unread(2, { valueOf: () => { throw new Error('asked') } }), 4, 'an unread slot asks its argument nothing')
    is(exports.boxed(1), want.boxed(1)); is(exports.boxed(-2), want.boxed(-2)); is(exports.stamp(), 1)
    for (const n of [5, 4]) { is(exports.odds(n), want.odds(n)); is(exports.held(), want.held()); is(exports.evens(n), want.evens(n)); is(exports.held(), want.held()) }
    let thrown = null
    try { exports.throws(-1) } catch (e) { thrown = e }
    ok(thrown instanceof RangeError && thrown.message === 'below zero', 'the error the module threw: ' + thrown?.message)
    // (a thrown number allocates nothing: the mark the host reads it by is the call's one effect)
    thrown = null
    try { exports.bails(-1) } catch (e) { thrown = e }
    is(thrown, 7, 'the number the module threw'); is(exports.bails(4), 8)
    // a BigInt at a number's slot is the engine's own refusal there, as `1n * 2` is JS's
    throws(() => exports.pure(1n, 2), TypeError, 'a BigInt is refused')
  })

// The codec's state is read and written around every call the host wraps (interop.js `codec`):
// V8 keeps it as fields. Built with a spread, or with an accessor in its literal, it was a
// dictionary, each write a hashed lookup: a wrapped call of two numbers took 21.9 ns where it
// takes 5.8 (M4, the callee alone in its process).
test('call release: the codec keeps its state as fields under V8', async () => {
  if (!process.versions?.v8) return
  let fast
  try { (await import('node:v8')).setFlagsFromString('--allow-natives-syntax'); fast = new Function('o', 'return %HasFastProperties(o)') } catch { return }
  const { memory } = jz(`const t = new Float64Array(4)
    export let f = (a) => { if (a > 1e300) throw 1; t[0] = a; return t[0] }`)
  ok(fast(codecOf(memory)), 'the codec of a module with memory')
})

// A module without memory names none (the section is its bytes, 40 where the whole module is 41):
// its host enters, releases and counts nothing for any call, so every export of numbers alone is
// the module's own function, one that writes a module's variable among them. A module that
// marks a thrown value keeps the host's function, which reads the mark.
for (const optimize of levels(0, 2, 3, 'size'))
  test(`call release: an export of numbers of a module without memory is the module's own function, at ${optimize}`, () => {
    const src = `let hits = 0
      export let mul = (a, b) => a * b
      export let counts = (a) => { hits += 1; return a + hits }
      export let unread = (a, skipped) => a * 2
      export let above = (a) => a > 0`
    const want = oracle(src), { exports, instance, memory } = jz(src, { optimize }), own = instance.exports
    is(memory, null, 'the module has no memory')
    is(WebAssembly.Module.customSections(new WebAssembly.Module(compile(src, { optimize })), 'jz:release').length, 0, 'and no section naming its exports')
    for (const name of ['mul', 'counts']) is(exports[name], own[name], `${name}: the module's own function`)
    for (const name of ['unread', 'above']) ok(exports[name] !== own[name], `${name}: called through the host's function`)
    is(exports.above(2), true, 'a result that is no number is decoded'); is(exports.above(-2), false)
    for (const [a, b] of [[2, 3], ['2', 3], [undefined, 1], [null, 1], [true, '0x10'], [{ valueOf: () => 7 }, [4]], [2], [NaN, 2]])
      is(exports.mul(a, b), want.mul(Number(a), Number(b)), `mul(${String(a)}, ${String(b)})`)
    is(exports.counts(1), want.counts(1)); is(exports.counts(1), want.counts(1))
    is(exports.unread(2, { valueOf: () => { throw new Error('asked') } }), 4, 'an unread slot asks its argument nothing')
    throws(() => exports.mul(1n, 2), TypeError, 'a BigInt is refused')

    // a thrown value is marked for the host to read: its exports are the host's functions
    const thrower = jz(`export let half = (a) => { if (a < 0) throw 7; return a / 2 }
      export let twice = (a) => a * 2`, { optimize })
    is(thrower.memory, null, 'the module that throws has no memory')
    ok(thrower.exports.twice !== thrower.instance.exports.twice, 'an export of a module that marks a thrown value is the host\'s function')
    let thrown = null
    try { thrower.exports.half(-1) } catch (e) { thrown = e }
    is(thrown, 7, 'the value the module threw')
    is(thrower.exports.half(3), 1.5); is(thrower.exports.twice(3), 6)
  })

// A Number whose NaN spells a box of the module's (undefined, null; either sign) is NaN, a
// number, to an export handed out as it is, as it is to one the host converts (interop.js
// numberArg): where a number enters a slot that may hold any value, the module makes its NaN the
// one NaN, so no payload the host hands reads as a value.
for (const optimize of levels(0, 2, 3, 'size'))
  test(`call release: a NaN of any payload is a number to an export handed out as it is, at ${optimize}`, async () => {
    const { UNDEF_NAN, NULL_NAN } = await import('../interop.js')
    const src = (memory) => `${memory ? 'const tab = new Float64Array(4)\n      export let stores = (a) => { tab[1] = a; return tab[1] }' : ''}
      let last
      const g = (x) => x === undefined ? 1 : 2
      const h = (x) => x == null ? 1 : 2
      const deep = (x, n) => n > 0 ? deep(x, n - 1) + (x === undefined ? 1 : 2) : (x === undefined ? 10 : 20)
      const pick = (x, y) => x === undefined ? y : x
      export let viaG = (a) => g(a * 1) + g()
      export let viaH = (a) => h(a + 0) + h(null)
      export let negG = (a) => g(-a) + g()
      export let minG = (a) => g(Math.min(a, 1)) + g()
      export let rec = (a) => deep(a * 1, 3) + deep(undefined, 2)
      export let dfl = (a) => pick(a * 1, 9) + pick(undefined, 1)
      export let coal = (a) => (a ?? 5) + 0
      export let keeps = (a) => { last = a * 1; return 0 }
      export let kept = () => last === undefined ? 1 : 2`
    for (const memory of [false, true]) {
      const text = src(memory), want = oracle(text), { exports, instance } = jz(text, { optimize })
      let asIs = 0
      for (const name of Object.keys(want)) {
        if (exports[name] === instance.exports[name]) asIs++
        for (const box of [UNDEF_NAN, NULL_NAN]) for (const sign of [0n, 1n << 63n]) {
          const x = new Float64Array(new BigUint64Array([box | sign]).buffer)[0]
          is(exports[name](x), want[name](x), `${name}(NaN ${(box | sign).toString(16)})${memory ? ', with memory' : ''}`)
          is(exports.kept(), want.kept(), `what ${name} left${memory ? ', with memory' : ''}`)
        }
      }
      // (the size tier and level 0 name none of a module with memory: each is the host's function there)
      if (!memory || optimize !== 'size' && optimize !== 0) ok(asIs >= 6, `${asIs} of them are the module's own functions${memory ? ', with memory' : ''}`)
    }
  })

test('call release: a call of numbers made while another runs tells it what it kept', () => {
  // `keep` crosses as it is when the host calls it, and by the general path
  // from inside `outer`'s call, whose release has to know what it kept.
  let inst
  const src = `import { poke } from 'host'
    let kept = []
    export let keep = (n) => { kept.push([n, 7]); return kept.length }
    export let outer = (buf) => { poke(); return buf.length }
    export let check = () => { let s = 0; for (let i = 0; i < kept.length; i++) s += kept[i][0] * 10 + kept[i][1]; return s }
    export let churn = (n) => { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
  let n = 0
  inst = jz(src, { host: 'js', imports: { host: { poke: () => inst.exports.keep(n) } } })
  let want = 0
  for (n = 0; n < 100; n++) { inst.exports.outer(new Float64Array(64).fill(n)); want += n * 10 + 7; inst.exports.churn(8) }
  for (n = 100; n < 200; n++) { inst.exports.keep(n); want += n * 10 + 7; inst.exports.churn(8) }
  is(inst.exports.check(), want, 'the arrays the calls kept read back intact')
})

// A frame whose result may be a heap value asks it as it returns: one the frame
// did not make (a number, a value older than the call) lets the frame give back
// what it allocated; one it made is the caller's, and the host, which takes a
// copy of a string, an array, an object or a collection, releases it then. The
// result test is independent of the optional reachability walk.
for (const optimize of levels(2, 3))
  test(`call release: a call whose result may be a heap value releases unless the result is of its making, at ${optimize}`, () => {
    const src = `const kept = ['a string the module holds, too long to pack', [7, 8, 9]]
      const risky = (n) => { if (n & 1) throw new Error('odd'); return n }
      export const first = (n) => { const a = [n, 3, 1, 2]; a.sort((x, y) => x - y); return a[0] }
      export const caught = (n) => { const t = new Float64Array(64); t[1] = n; try { return risky(n) } catch (e) { return t[1] + 0.5 } }
      export const round = (n) => JSON.parse(JSON.stringify({ a: [n, n + 1], b: 'x' })).a[1]
      export const pair = (n) => { const [a, b] = [n, n + 1]; const { x, y } = { x: a, y: b }; return x + y }
      export const pick = (n) => { const made = ['made ' + n + ' zzzzzzzzzzzzzzzzzzzzzz', [n, n]]; return n % 3 ? made[n % 3 - 1] : kept[n % 2] }
      export const held = (n) => kept[n & 1]
      export const churn = (n) => { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
    const want = oracle(src), { exports, memory } = jz(src, { optimize })
    let n = 0
    for (const name of ['first', 'round', 'pair', 'held', 'pick']) {
      for (let i = 0; i < 12; i++) { is(exports[name](i), want[name](i), `${name}(${i})`); exports.churn(6) }
      n = 0
      is(growth(memory, () => exports[name](n++)), 0, `${name} keeps nothing at ${optimize}`)
    }
    // a catch that ran keeps nothing by itself: the frames the exception left stored nothing
    for (let i = 0; i < 12; i++) { is(exports.caught(i), want.caught(i), `caught(${i})`); exports.churn(6) }
    n = 0
    is(growth(memory, () => exports.caught(n++)), 0, `a call a catch ran in keeps nothing at ${optimize}`)
  })

for (const optimize of levels(2, 3))
  test(`call release: a result the host takes a copy of goes with the call, a view of the module's memory stays, at ${optimize}`, () => {
    const src = `export const str = (n) => 'value ' + n + ' of a string too long to pack'
      export const obj = (n) => ({ a: n, b: [n, n], s: 'field ' + n + ' zzzzzzzzzzzzzzzzzz' })
      export const map = (n) => new Map([[n, 'v' + n + ' zzzzzzzzzzzzzzzzzzzzzz'], ['k', n]])
      export const typed = (n) => { const a = new Float64Array(4); a[0] = n; return a }
      export const holds = (n) => ({ a: n, t: new Float64Array([n, n + 1]) })
      export const churn = (n) => { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
    const want = oracle(src), { exports, memory } = jz(src, { optimize })
    const plain = (v) => v instanceof Map ? [...v] : ArrayBuffer.isView(v) ? [...v] : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v
    for (const [name, copied] of [['str', true], ['obj', true], ['map', true], ['typed', false], ['holds', false]]) {
      const got = [], used = memory.used
      for (let i = 0; i < 40; i++) { got.push(exports[name](i)); exports.churn(8) }
      // read after the heap was written over forty times
      for (let i = 0; i < 40; i++) is(plain(got[i]), plain(want[name](i)), `${name}(${i}) reads back`)
      if (copied) is(memory.used - used, 0, `${name}: the host holds a copy, the call's memory went at ${optimize}`)
      else ok(memory.used - used >= 40 * 32, `${name}: the host holds a view, the call's memory stays at ${optimize}: ${memory.used - used}`)
    }
  })

// An array literal returned as its elements is several results: the frame
// holds each in a local past its restore, and asks each.
for (const optimize of levels(2, 3))
  test(`call release: a call that returns several values releases unless one is of its making, at ${optimize}`, () => {
    const src = `const kept = ['a string the module holds, too long to pack']
      const pair = (n) => { const t = []; for (let i = 0; i < n + 8; i++) t.push([i, i * 2]); if (n < 0) return [0, -1]; return [t.length, t[3][1]] }
      export const two = (n) => pair(n)
      export const sum = (n) => { const [a, b] = pair(n); return a + b }
      export const mixed = (n) => { const t = [n, n + 1]; return n % 2 ? [t[0], 'made ' + n + ' zzzzzzzzzzzzzzzzzzzzzz'] : [t[1], kept[0]] }
      export const nested = (n) => [n, [n + 1, 'nested ' + n + ' zzzzzzzzzzzzzzzzzz'], { k: n }]
      export const view = (n) => { const a = new Float64Array(4); a[0] = n; return [n, a] }
      export const churn = (n) => { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
    const want = oracle(src), { exports, memory } = jz(src, { optimize })
    const plain = (v) => ArrayBuffer.isView(v) ? [...v] : Array.isArray(v) ? v.map(plain) : v
    for (const name of ['two', 'sum', 'mixed', 'nested']) {
      const got = []
      for (let i = -1; i < 12; i++) { got.push(exports[name](i)); exports.churn(6) }
      for (let i = -1; i < 12; i++) is(plain(got[i + 1]), plain(want[name](i)), `${name}(${i}) reads back`)
      let n = 0
      is(growth(memory, () => exports[name](n++ % 9)), 0, `${name} keeps nothing at ${optimize}`)
    }
    const got = [], used = memory.used
    for (let i = 0; i < 20; i++) { got.push(exports.view(i)); exports.churn(6) }
    for (let i = 0; i < 20; i++) is(plain(got[i]), plain(want.view(i)), `view(${i}) reads back`)
    ok(memory.used - used >= 20 * 32, `a view among them holds the call's memory: ${memory.used - used}`)
  })

// A handler takes for the escape flag the lowest it stood at since the
// outermost frame was entered: the frames an exception left did not hand
// theirs back.
for (const optimize of levels(2, 3, 'size'))
  test(`call release: a call in which a catch ran keeps what its frames stored, at ${optimize}`, () => {
    const src = `const st = { cur: null, n: 0 }
      const fail = (n) => { const t = [n, n, n]; throw new RangeError('no ' + n + ' ' + t.length) }
      const deep = (n) => { st.cur = [n, n + 1]; return fail(n) }
      const mid = (n) => { const t = new Float64Array(32); t[0] = n; st.n = t[0]; if (n & 1) st.cur = ['odd', n]; return fail(n) + t[0] }
      export const none = (n) => { const t = new Float64Array(64); t[1] = n; try { return fail(n) } catch (e) { return t[1] + e.message.length } }
      export const stored = (n) => { const t = new Float64Array(64); t[1] = n; try { return deep(n) } catch (e) { return t[1] } }
      export const between = (n) => { const t = [n]; try { return mid(n) } catch (e) { return t[0] } }
      export const after = (n) => { let r = 0; try { r = fail(n) } catch (e) { r = -1 } st.cur = [n, r]; return r }
      export const last = (n) => { let r = 0; try { r = deep(n) } catch (e) { r = -2 } finally { st.n = n + r } return r }
      export const read = () => st.cur === null ? 'null' : st.cur.join() + ':' + st.n
      export const churn = (n) => { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
    const want = oracle(src), { exports, memory } = jz(src, { optimize })
    for (const name of ['none', 'stored', 'between', 'after', 'last']) for (let i = 0; i < 10; i++) {
      is(exports[name](i), want[name](i), `${name}(${i})`)
      exports.churn(8)
      is(exports.read(), want.read(), `${name}(${i}): what the frames stored reads back`)
    }
    if (optimize === 'size') return   // no walk and no asked result there: a call that stored keeps whole
    let n = 0
    is(growth(memory, () => exports.none(n++)), 0, `a call whose frames stored nothing keeps nothing at ${optimize}`)
    const used = memory.used
    for (let i = 0; i < 50; i++) exports.stored(i)
    ok(memory.used - used <= 50 * 96, `one that stored a pair keeps the pair, not the 0.5 KB beside it, at ${optimize}: ${(memory.used - used) / 50} a call`)
  })

// A frame whose tail call is dispatched (narrow's typed guard: one arm calls
// the clone, the other the function) returns from inside the value it
// returns.
for (const optimize of levels(2, 3, 'size'))
  test(`call release: a frame whose tail call is dispatched restores on each of its returns, at ${optimize}`, () => {
    const src = `const st = { last: null }
      const sc = { f: new Float64Array(8), re: new Float64Array(8), im: new Float64Array(8) }
      const win = new Float64Array(8).fill(0.5), src = new Float64Array(8).fill(3)
      function fill(input, out) { const re = out[0], im = out[1], n = input.length; for (let i = 0; i < n; i++) { re[i] = input[i] * 2; im[i] = -input[i] } return out }
      function dot(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
      function analyze(src, win) { const N = win.length, f = sc.f; for (let i = 0; i < N; i++) f[i] = src[i] * win[i]; return fill(f, [sc.re, sc.im]) }
      function energy(src, win) { const N = win.length, f = new Float64Array(N); for (let i = 0; i < N; i++) f[i] = src[i] * win[i]; return dot(f, win) }
      export function run(k) {
        st.last = [k, k + 1]
        let s = 0
        for (let j = 0; j < k; j++) { const o = analyze(src, win); s += o[0][1] + o[1][2] + energy(src, win) }
        return s + fill([1, 2], [[0, 0], [0, 0]])[0][1] + dot([1, 2], [3, 4])
      }
      export const last = () => st.last === null ? -1 : st.last[1]
      export const churn = (n) => { const a = []; for (let i = 0; i < n; i++) a.push('c' + i + 'yyyyyyyyyyyyyyyy'); return a.length }`
    const want = oracle(src), { exports } = jz(src, { optimize: { level: optimize, sourceInline: false } })
    for (const k of [3, 5, 2]) {
      is(exports.run(k), want.run(k), `run(${k})`)
      exports.churn(64); want.churn(64)
      is(exports.last(), want.last(), `the pair run(${k}) stored reads back`)
    }
  })

// The same, through a string result: `snapshot` copies a Map and returns a
// string; `update`'s tail call of it dispatches.
for (const optimize of levels(2, 3))
  test(`call release: a frame copying a Map and returning a string restores on its dispatched return, at ${optimize}`, () => {
    const src = `const source = new Map([['seed', [7]]]); const sink = []
      export function update(n) { for (let i = 0; i < n; i++) source.set('key' + i, [i]); for (let i = 1; i < n; i += 2) source.delete('key' + i); return snapshot() }
      export function snapshot() { const copy = new Map(source); let count = 0, sum = 0; for (const e of copy) { if (e == null) sink.push(e); count++; sum += e[1][0] } return copy.size + ':' + count + ':' + sum }
      export let churn = n => new Float64Array(n).length`
    const want = oracle(src), { exports, memory } = jz(src, { optimize })
    const both = (name, ...args) => is(exports[name](...args), want[name](...args), `${name}(${args.join()})`)
    both('update', 0); both('snapshot'); memory.reset(); both('churn', 1024); both('snapshot'); memory.reset()
    both('update', 1); both('snapshot'); memory.reset(); both('update', 4); both('snapshot')
  })

test('call release: an abandoned conditional frame preserves earlier escapes', () => {
  const src = `const st = { value: null, other: null }
    const leaf = n => {
      const a = new Float64Array(40); a[0] = n
      if (n > 0) throw new Error('stop')
      if (n < 0) st.other = [n]
      return a[0] + 10
    }
    const middle = n => { st.value = [n, n + 1]; return leaf(n) + 1 }
    export const call = n => { try { return middle(n) } catch (e) { return -1 } }
    export const read = () => st.value === null ? 'null' : st.value.join(',')
    export const churn = n => { const a = new Float64Array(200); for (let i = 0; i < a.length; i++) a[i] = n; return a[99] }`
  for (const level of levels(false, 1, 2, 3, 'size')) {
    // Keep the throwing frame: inlining it masks the missing escape-history join.
    const optimize = level === false ? false : { level, sourceInline: false }
    const want = oracle(src), { exports } = jz(src, { optimize })
    for (const n of [0, 1, 2, -1, 3, 0, 4]) {
      is(exports.call(n), want.call(n), `${level}: call ${n}`)
      exports.churn(44)
      is(exports.read(), want.read(), `${level}: retained state after ${n}`)
    }
  }
})

test('call release: a boxed result releases numeric calls and preserves heap results', () => {
  const src = `export const sum = a => { let n = 0; for (const x of a) n += x; return n }
    export const rest = (...a) => { let n = 0; for (const x of a) n += x; return n }
    export const nested = a => { const n = sum(a); return n + n }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const want = oracle(src), { exports: got, memory } = jz(src, { optimize })
    for (const name of ['sum', 'rest', 'nested']) {
      const call = (mod, a) => name === 'rest' ? mod[name](...a) : mod[name](a)
      for (const a of [[1,2,3], ['a sufficiently long string', ' and another'], [4,5], [NaN], [Infinity]])
        is(call(got, a), call(want, a), `${name} mixed results, O${optimize}`)
      is(growth(memory, () => call(got, [1,2,3])), 0, `${name} numeric calls, O${optimize}`)
    }
  }
})

test('call release: a boxed heap result survives an outlined escaping callee', () => {
  const source = `const state = { last: null }
    export function mixed(n) {
      state.last = [n]
      const out = n < 0 ? [n, n + 1] : n
      const scratch = []
      for (let i = 0; i < 100; i++) scratch.push([i, n])
      return out
    }
    export function nested(n) {
      const out = mixed(n)
      const scratch = []
      for (let i = 0; i < 100; i++) scratch.push([i, n])
      return [out, state.last[0], scratch.length]
    }
    export const read = () => state.last[0]`
  for (const level of levels(0, 1, 2, 3, 'size')) {
    const want = oracle(source)
    const { exports: got } = jz(source, { optimize: { level, sourceInline: false, watr: false } })
    for (const n of [1, -1, NaN, -8, 8, -1]) {
      is(got.mixed(n), want.mixed(n), `direct result, O${level}`)
      is(got.nested(n), want.nested(n), `result after caller allocation, O${level}`)
      is(got.read(), want.read(), `retained root, O${level}`)
    }
  }
})

test('call release: a numeric dynamic result does not release a retained argument', () => {
  const src = `let saved
    export const sum = (a, keep) => { let n = 0; for (const x of a) n += x; if (keep) saved = a; return n }
    export const read = () => saved`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { exports: got, memory } = jz(src, { optimize })
    is(got.sum([3,4,5], true), 12)
    const held = memory.used
    ok(held > 0, `retained argument, O${optimize}`)
    is(growth(memory, () => got.sum([8,9,10], false)), 0, `temporary calls, O${optimize}`)
    is(got.read(), [3,4,5], `retained contents, O${optimize}`)
    is(memory.used >= held, true, `retained storage, O${optimize}`)
  }
})

test('retained record updates stay numeric beside an exported record of the same layout', () => {
  const src = `let saved
    export const step = n => { const o = {x:n}, a = o; saved = a; a.x++; return saved.x }
    export const record = n => { const o = {x:n}; let r = o; return r }
    export const read = () => saved.x`
  for (const optimize of levels(0, 1, 2, 3)) {
    const want = oracle(src), { exports: got } = jz(src, { optimize })
    for (const n of [0,4,-3,0.25,100,NaN,Infinity]) {
      is(got.step(n), want.step(n), `step ${n}, O${optimize}`)
      is(got.record(n), want.record(n), `separate result ${n}, O${optimize}`)
      is(got.read(), want.read(), `retained state ${n}, O${optimize}`)
    }
  }
})

test('call release: a class allocation survives its last method call then releases with the caller', () => {
  const src = `export class Gain {
    constructor(n, gain) { this.buf = new Float32Array(n); this.gain = gain }
    process() { const b = this.buf, g = this.gain; for (let i = 0; i < b.length; i++) b[i] *= g; return b[0] }
  }
  export const run = (n, gain) => {
    const g = new Gain(n, gain); g.buf[0] = 2; g.process(); return g.process()
  }
  export const retained = n => new Gain(n, 0.5)`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { exports: got, memory } = jz(src, { optimize })
    is(got.run(8, 0.5), 0.5, `last method reads live storage, O${optimize}`)
    const kept = got.retained(8)
    kept.buf[0] = 12
    is(growth(memory, () => got.run(8, 0.5)), 0, `scalar calls leave no allocations, O${optimize}`)
    is(kept.buf[0], 12, `a returned instance stays live, O${optimize}`)
  }
})

// A returned JS view names its bytes directly: a newly made descriptor over
// older storage does not require retaining this call's argument copies.
test('call release: views of older storage release copied arguments and new descriptors', () => {
  const src = `const old = new Float64Array([3, 4])
    export function owned(a) { if (!a.length) return old; return old }
    export function slice(a) { return old.subarray(0, a.length ? 1 : 2) }
    export function data(a) { return new DataView(old.buffer, old.byteOffset, a.length ? 8 : 16) }
    export function nested(a) { return { view: old.subarray(0, a.length ? 1 : 2) } }
    export function churn(n) { const t = new Float64Array(64); t.fill(n); return t[0] }`
  for (const optimize of levels(2, 3)) {
    const { exports: m, memory } = jz(src, { optimize })
    for (const name of ['owned', 'slice', 'data', 'nested']) {
      const before = memory.used, saved = []
      for (let i = 0; i < 12; i++) saved.push(m[name]([1, 2, 3]))
      is(memory.used - before, 0, `${name} keeps no fresh storage at ${optimize}`)
      m.churn(9)
      for (const result of saved) {
        const view = name === 'nested' ? result.view : result
        is(view instanceof DataView ? view.getFloat64(0, true) : view[0], 3)
      }
    }
  }
})

// An arm a literal decides against is dropped by the emitter, its stores with
// it: a site the census listed there is no escape.
for (const optimize of levels(2, 3, 'size'))
  test(`call release: a store in an arm a literal decides against is no escape, at ${optimize}`, () => {
    const src = `const st = { sos: null }
      function biquad(f) { return { b0: f, b1: f * 2, b2: f * 3, a1: f * 4, a2: f * 5 } }
      function lr(order, f, fs) { const low = [], high = []; for (let k = 0; k < order / 2; k++) { low.push(biquad(f / fs)); high.push(biquad(fs / f)) } return { low, high } }
      function crossover(freqs, order, fs) {
        const bands = []
        for (let i = 0; i <= freqs.length; i++) {
          if (i === 0) bands.push(lr(order, freqs[0], fs).low)
          else if (i === freqs.length) bands.push(lr(order, freqs[i - 1], fs).high)
          else { let hp = lr(order, freqs[i - 1], fs).high, lp = lr(order, freqs[i], fs).low; bands.push(hp.concat(lp)) }
        }
        if ((order / 2) % 2) {
          for (let i = 1; i < bands.length; i += 2) {
            let sos = bands[i].slice()
            let c = sos[0]
            sos[0] = { ...c, b0: -c.b0, b1: -c.b1, b2: -c.b2 }
            bands[i] = sos
          }
        }
        return bands
      }
      function energy(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return s }
      export function process(n) {
        if (st.sos === null) st.sos = crossover([n + 100], 4, 48000)
        const tmp = new Float64Array(64 + (n & 7))
        for (let i = 0; i < tmp.length; i++) tmp[i] = st.sos[1][0].b0 * i
        return energy(tmp) + st.sos.length
      }
      export const read = () => st.sos[1][0].b0 + st.sos[0][0].a2`
    const want = oracle(src), { exports, memory } = jz(src, { optimize })
    for (let i = 0; i < 6; i++) is(exports.process(i), want.process(i), `process(${i})`)
    is(exports.read(), want.read(), 'the bands the first call kept read back')
    let n = 6
    is(growth(memory, () => exports.process(n++)), 0, `a call keeps nothing for the arm it never runs at ${optimize}`)
  })


test('call release: dropped short-circuit stores do not retain scratch frames', () => {
  for (const gate of [
    '(order / 2) % 2 && (st.a = [n])',
    '(1 - (order / 2) % 2) || (st.a = [n])',
    '(order / 2) % 2 ? st.a = [n] : 0',
  ]) for (const optimize of levels(2, 3, 'size')) for (const order of [4, 2]) {
    const src = `const st = { a: null }
      function step(order, n) {
        if (st.a === null) st.a = [3];
        ${gate};
        const tmp = new Float64Array(20 + (n & 3)); tmp[0] = st.a[0]
        return tmp[0] + tmp.length
      }
      export const run = n => step(${order}, n)
      export const churn = n => { const a = new Float64Array(200); a.fill(n); return a[99] }
      export const read = () => st.a[0]`
    const want = oracle(src), { exports: e, memory } = jz(src, { optimize })
    for (const n of [0, 0, 7, 0]) {
      is(e.run(n), want.run(n), `${gate}, order ${order}, O${optimize}`)
      is(e.churn(9), 9)
      is(e.read(), want.read(), 'retained state survives scratch reuse')
    }
    if (order === 4) is(growth(memory, () => e.run(7)), 0, 'the discarded store is no escape')
  }
})

test('call release: a value kept ahead of a caught throw stands after the frame', () => {
  // The callee's throw leaves the escape flag at the lowest it stood, for the handler to
  // take: a body that had read that one as it was entered gave back what it had just kept.
  const throwing = `const g = (i) => { const t = [i, i + 1, i + 2]; if (i > 1e9) log[0] = t; if (t[2] > 1) throw t[1]; return t[0] }
      const churn = () => { let s = 0; for (let i = 0; i < 40; i++) { const q = [i, i, i, i, i, i, i, i]; s += q[i & 7] } return s }`
  for (const [form, src] of Object.entries({
    loop: `const keep = [null], log = [null]
      ${throwing}
      export const f = (n) => { let s = 0; keep[0] = { a: [n, n + 1, n + 2, n + 3] }; for (let i = 0; i < 4; i++) { try { s += g(i + n) } catch (e) { s += 1 } } return s }
      export const h = () => churn() + keep[0].a[0] * 1000 + keep[0].a[3]`,
    twice: `let keep = null; const log = [null]
      ${throwing}
      const k = (n) => { let s = 0; const u = [n, n]; keep = { a: [n, n + 1, n + 2, n + 3] }; try { s += g(n) } catch (e) { s += 1 } try { s += g(n + 1) } catch (e) { s += 1 } return s + u[0] }
      export const f = (n) => k(n) + churn()
      export const h = () => churn() + keep.a[0] * 1000 + keep.a[3]`,
  })) for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const want = oracle(src), { exports } = jz(src, { optimize })
    for (const n of [5, 7]) {
      is(exports.f(n), want.f(n), `${form} O${optimize}: f(${n})`)
      is(exports.h(), want.h(), `${form} O${optimize}: what f(${n}) kept`)
    }
  }
})

// Closures of one text are one body in the module (wat/assemble/closure-table.js), and a frame is given by a closure's name:
// `via` over a function that counts was given one that restores the heap as it returns, and `via` over a function that makes
// an array ran the same body.
test('call release: a body two closures share keeps what either of them hands out', () => {
  const HANDS = {
    'an array': ['(n) => [n, n + 1]', 'v[0] * 10 + v[1]'], 'an object': ['(n) => ({ a: n, b: [n] })', 'v.a * 10 + v.b[0]'], 'a text': ["(n) => 'text of letters ' + n", 'v.length + v.charCodeAt(16)'],
    'a typed array': ['(n) => new Float64Array([n, n + 1])', 'v[0] * 10 + v[1]'], 'a function': ['(n) => (m) => n * m', 'v(3)'], 'a Map': ["(n) => new Map([['k', n]])", "v.get('k')"],
  }
  for (const how of ['(...a) => f.apply(null, a)', '(x) => f.call(null, x)']) for (const [name, [made, read]] of Object.entries(HANDS)) for (const first of ['count', 'make']) {
    const both = { count: 'count = via((n) => n * 2)', make: `make = via(${made})` }, src = `const via = (f) => ${how}
      const ${both[first]}, ${both[first === 'count' ? 'make' : 'count']}
      const read = (v) => ${read}
      export const f = (n) => { const a = count(n), b = make(n), c = make(n + 5), d = count(n + 7), e = make(n + 9); return [a, read(b), read(c), d, read(e)].join() }`
    const js = oracle(src)
    for (const optimize of levels(1, 2, 'size', 'speed')) { const { f } = jz(src, { optimize }).exports; for (const n of [2, 5]) is(f(n), js.f(n), `${name} by ${how}, ${first} first, O${optimize}: f(${n})`) }
  }
})

// `for (k in d)` reads the list of keys it made back by the table's address and size (module/core.js `__hash_keys_ro`): the
// next call's table stands where the last one's did, and at levels 0 and 1, where no frame gives a call's memory back and the
// host does, it was answered with the freed list. The module hands the host the caches' epoch to move (`__jz_enumc`).
test('call release: a table listed in one call of the host and another in the next are each listed by their own keys', () => {
  const own = "const d = {}; for (let i = 0; i < n; i++) d['k' + (at + i)] = at + i;"
  const LISTED = {
    'a number': `export const f = (n, at) => { ${own} let s = 0; for (const k in d) s += d[k]; return s }`, 'a text': `export const f = (n, at) => { ${own} let s = ''; for (const k in d) s += k + d[k]; return s }`,
    'a Boolean': `export const f = (n, at) => { ${own} let ok = true; for (const k in d) if (d[k] < at) ok = false; for (const k in d) if (d[k] === undefined) ok = false; return ok }`,
    'by a held function': `const H = [(d) => { let s = 0; for (const k in d) s += d[k]; return s }, (d) => 1]; export const f = (n, at) => { ${own} return H[n > 0 ? 0 : 1](d) }`,
  }
  for (const [name, src] of Object.entries(LISTED)) for (const optimize of levels(0, 1, 2, 'size', 'speed')) {
    const js = oracle(src), { exports, memory } = jz(src, { optimize })
    for (const [n, at] of [[3, 0], [3, 10], [3, 5], [40, 0], [40, 100]]) is(exports.f(n, at), js.f(n, at), `${name}, O${optimize}: f(${n}, ${at})`)
    memory.reset()
    is(exports.f(40, 300), js.f(40, 300), `${name}, O${optimize}: after a reset`)
  }
})
