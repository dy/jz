// Wide integer accumulation (src/optimize/wide-accumulator.js): an f64
// accumulator updated by int32 steps and read only through ToInt32 sinks is
// carried as i64 in a guarded loop clone, falling back to the original f64
// loop at the iteration where it would leave the exact-integer range.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onKernel } from './_matrix.js'
import { oracle, funcWat, jz, compile } from './util.js'
import { genProgram } from '../scripts/perf-corpus.mjs'
import parseWat from 'watr/parse'
import { walkAst } from '../src/ast.js'

const fn = (body) => `export function f(n,p,a){${body}}`
const PROGRAMS = {
  caught: fn('let acc=0;try{for(let i=0;i<n;i++){acc+=((p^i)|0);if(i===2)throw 3}}catch(e){}return acc'),
  signedZero: fn('let acc=0;for(let i=0;i<n;i++)acc=-0-(acc+((p^i)&0));return 1/acc'),
  seed15: genProgram('mixed', 15).replace('export let f = (n, p0, p1, p2) =>', 'export function f(n, p0, p1, p2)'),
  seed29: genProgram('mixed', 29).replace('export let f = (n, p0, p1, p2) =>', 'export function f(n, p0, p1, p2)'),
  // Grows by INT32_MAX per trip: leaves the exact range after 2²² trips, where JS rounds.
  bail: fn('let acc=0;for(let i=0;i<n;i++)acc=acc+((2147483647+(acc|0)*0)|0);return acc'),
  negative: fn('let acc=0;for(let i=0;i<n;i++)acc=acc-((p|0)+(acc&0));return acc'),
  ring: fn('let acc=0;for(let i=0;i<n;i++)acc=acc+(((acc+(p^i))|0)>>1);return acc'),
  sum: fn('let acc=0;for(let i=0;i<n;i++)acc=acc+((3<<acc)|0)+((p|0)&(i|0));return acc'),
  twoSteps: fn('let acc=0;for(let i=0;i<n;i++){acc=acc+((p^i)|0);if((acc&7)==5)break;if((acc&3)==1)continue;acc=acc+1}return acc'),
  fromParam: fn('let acc=+a;for(let i=0;i<n;i++)acc=acc+(((acc|0)^(p^i))|0);return acc'),
  pair: fn('let x=0,y=1;for(let i=0;i<n;i++){x=x+((y|0)^i);y=y+((x|0)|1)}return x*3+y'),
  early: fn('let acc=0;for(let i=0;i<n;i++){acc=acc+((p^i)|0);if((acc|0)==-77)return i}return acc'),
  whileSink: fn('let acc=0,i=0;while((acc|0)!=-1&&i<n){acc=acc+((p^i)|0);i++}return acc'),
  outer: fn('let acc=0;for(let j=0;j<3;j++){for(let i=0;i<n;i++)acc=acc+((p^i)|0);acc=acc+((acc>>2)|0)}return acc'),
}
// Zero trips, short and long runs (below and past the 2²² INT32_MAX trips of `bail`),
// then entry values: -0, a fraction, NaN, ±∞, and integers around ±2⁵³.
const ARGS = [[-1, 7, 0], [0.5, 7, 0], [NaN, 7, 0], [0, 1.5, 0], [1, 1.5, 0], [7, 1.5, 0], [1000, 2.7, 0], [500000, 0.3, 0], [3000000, 1.5, 0], [6000000, 7, 0],
  [50, 1.5, -0], [50, 1.5, 0.5], [50, 1.5, NaN], [50, 1.5, Infinity], [50, 1.5, -Infinity],
  [50, 1.5, 2 ** 53], [50, 1.5, -(2 ** 52)], [3, 1.5, 9e15], [3, 1.5, -9007194324828160]]

test('wide accumulator: every shape matches JS at every tier and regime', () => {
  for (const [name, src] of Object.entries(PROGRAMS)) {
    const want = oracle(src).f
    for (const optimize of levels(0, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports.f
      for (const args of ARGS) is(got(...args), want(...args), `${name} ${optimize} (${args.join(',')})`)
    }
  }
})

test('wide accumulator: the clone never reads its float carrier; the size tier keeps one loop', () => {
  if (onKernel()) return
  const count = (text, re) => (text.match(re) || []).length
  for (const name of ['seed15', 'seed29', 'bail', 'ring', 'sum', 'twoSteps', 'fromParam', 'pair', 'early', 'whileSink']) {
    const src = PROGRAMS[name]
    const versioned = funcWat(compile(src, { optimize: { level: 2, watr: false, wideAccumulator: true }, wat: true }), 'f')
    const carriers = count(versioned, /\(local \$__wa\d+ i64\)/g)
    ok(carriers >= 1, `${name}: carried as i64`)
    // Each restore names its original and widened carrier. The widened loop
    // must never read the original: even a conversion hidden in an update is
    // forbidden. Independent float locals may still need their own conversions.
    const ir = parseWat(versioned), originals = new Map(), loops = []
    walkAst(ir, { enter: n => {
      if (n[0] === 'local.set' && n[2]?.[0] === 'f64.convert_i64_s' && /^\$__wa\d+$/.test(n[2][1]?.[1])) originals.set(n[2][1][1], n[1])
      if (n[0] === 'loop') loops.push(n)
    } })
    const covered = new Set()
    for (const loop of loops) {
      const reads = new Set()
      walkAst(loop, { enter: n => { if (n[0] === 'local.get') reads.add(n[1]) } })
      for (const [wide, original] of originals) if (reads.has(wide)) {
        covered.add(wide)
        ok(!reads.has(original), `${name}: ${wide}'s loop never reads ${original}`)
      }
    }
    is(covered.size, carriers, `${name}: every widened carrier is checked`)
    ok(/i64\.(add|sub)/.test(versioned), `${name}: integer update`)
    ok(!/\$__wa\d+/.test(compile(src, { optimize: 'size', wat: true })), `${name}: size tier is not versioned`)
  }
  // Level 2 versions on its own; a step without any ToInt32 read still qualifies.
  ok(/\$__wa\d+/.test(compile(PROGRAMS.seed29, { optimize: 2, wat: true })), 'level 2 versions the loop')
  ok(/\$__wa\d+/.test(compile(fn('let acc=0;for(let i=0;i<n;i++)acc=acc+1;return acc'), { optimize: { level: 2, watr: false }, wat: true })), 'a constant step alone qualifies')
  // A plain f64 read of the accumulator inside the loop declines the whole loop.
  const plainRead = fn('let acc=0,s=0;for(let i=0;i<n;i++){acc=acc+((p^i)|0);s+=acc*0.5}return s+(acc|0)')
  ok(!/\$__wa\d+/.test(compile(plainRead, { optimize: 2, wat: true })), 'declined: f64 read')
})

// Exceptions must preserve the pre-throw accumulator, including observations
// after the catch. These functions deliberately decline versioning.
test('wide accumulator: caught exits and signed zero retain the scalar loop', () => {
  for (const name of ['caught', 'signedZero']) {
    const src = PROGRAMS[name]
    for (const n of [0, 1, 2, 4]) is(jz(src, { optimize: 'speed' }).exports.f(n, 7), oracle(src).f(n, 7), `${name} n=${n}`)
    if (!onKernel()) ok(!/\$__wa/.test(compile(src, { optimize: { level: 2, watr: false, wideAccumulator: true }, wat: true })), `${name}: declined`)
  }
})

test('wide accumulator: a guard temporary read after the loop remains live', () => {
  const src = fn('let acc=0,t=0;for(let i=0;i<n;i++){t=acc+((p^i)|0);acc+=t|0}return t+acc')
  const want = oracle(src).f
  for (const optimize of levels(0, 2, 3, 'size')) {
    const got = jz(src, { optimize }).exports.f
    for (const n of [0, 1, 4, 1000]) is(got(n, 7), want(n, 7), `${optimize} n=${n}`)
  }
})

test('wide accumulator: a float-tested cursor leaves an independent integer carrier eligible', () => {
  const src = `export function f(n,p,start){let acc=0,i=+start;
    while(i<n){acc+=(p^i)|0;i+=1}return [acc,i]}`
  const want = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(src, { optimize }).exports.f
    for (const args of [[0,7,0], [4,7,0], [4,7,0], [1.5,2147483647,0.25],
      [3,-2147483648,-0], [3,7,NaN], [3,7,Infinity], [3,7,4], [4,7,0]])
      is(got(...args), want(...args), `${optimize}: ${args.join(',')}`)
  }
  if (!onKernel()) {
    const wat = funcWat(compile(src, { optimize: { level: 2, watr: false, versionIntegralLoops: false }, wat: true }), 'f')
    is((wat.match(/\(local \$__wa\d+ i64\)/g) || []).length, 1, 'only the integer accumulator is carried')
    ok(/f64\.lt/.test(wat), 'the cursor retains its Number comparison')
  }
})

test('wide accumulator: deleted conversion tees cannot feed a later read', async () => {
  const { default: parseWat } = await import('watr/parse')
  const { wideAccumulator } = await import('../src/optimize/wide-accumulator.js')
  const fn = parseWat(`(func $f (param $n i32) (result f64)
    (local $i i32) (local $acc f64) (local $tmp f64)
    (block $exit (loop $loop
      (br_if $exit (i32.ge_s (local.get $i) (local.get $n)))
      (local.set $acc (f64.add (local.get $acc) (f64.convert_i32_s
        (select (i32.wrap_i64 (i64.trunc_sat_f64_s
          (local.tee $tmp (f64.add (local.get $acc) (f64.const 1)))))
          (i32.const 0) (f64.ne (local.get $tmp) (f64.const inf))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $loop)))
    (local.get $tmp))`)
  const before = JSON.stringify(fn)
  wideAccumulator(fn)
  is(JSON.stringify(fn), before, 'live-out guard temporary prevents the rewrite')
})

// A loop whose passes a counter bounds (optimize/word-ranges.js loopTrips) moves its
// carrier by at most passes × steps: entered from a literal, the carrier needs no test
// on entry or per pass, and the loop as written does not stay beside it.
test('wide accumulator: a counted loop from a literal carries its sum alone', () => {
  const prefix = `export let f = (seed) => {
    const count = new Int32Array(256)
    let s = seed | 0
    for (let i = 0; i < 256; i++) { s = (s * 1103515245 + 12345) | 0; count[i] = s }
    let sum = 0
    for (let i = 0; i < 256; i++) { const c = count[i]; count[i] = sum; sum += c }
    let h = 0
    for (let i = 0; i < 256; i++) h = (h * 31 + count[i]) | 0
    return h
  }`
  const tokens = `const scan = (s, len) => {
    let tokens = 0, inWord = 0
    for (let i = 0; i < len; i++) {
      const c = s.charCodeAt(i)
      if (c > 32) { if (!inWord) tokens++; inWord = 1 } else inWord = 0
    }
    return Math.imul(tokens, 16777619) ^ tokens
  }
  export let f = (k) => {
    let s = ''
    for (let i = 0; i < 4; i++) s = s + 'let alpha_12 = beta + 12345; if (alpha_12 >= 99) { total = total + alpha_12; }\\n'
    return scan(s, s.length + 4 - (k & 15))
  }`
  const want = oracle(prefix).f, got = jz(prefix, { optimize: 'speed' }).exports.f
  for (const seed of [0, 1, 7, -5, 2147483647]) is(got(seed), want(seed), `prefix seed=${seed}`)
  const tw = oracle(tokens).f, tg = jz(tokens, { optimize: 'speed' }).exports.f
  for (let k = 0; k < 16; k++) is(tg(k), tw(k), `tokens k=${k}`)
  if (onKernel()) return
  // (the loops counted are the copies' own: none in rounds)
  const pw = funcWat(compile(prefix, { optimize: { level: 'speed', unrollRounds: false }, wat: true }), 'f')
  ok(/i64\.add/.test(pw) && !/\$__to_int32/.test(pw), 'the sum adds as an integer and stores its low word')
  is((pw.match(/\(loop /g) || []).length, 3, 'no loop as written beside the copy')
  const tk = funcWat(compile(tokens, { optimize: 'speed', wat: true }), 'f')
  // (a count no word of which the loop reads, its passes counted: its f64 update is exact as it stands, and
  // the carrier would only reshape the loop, which watr then rotates; tokenizer's scan ran 0.78 of its time on
  // x64 with it, its rotated loop as slowly with the f64 count as with the carrier)
  // (each loop's own text, to its closing parenthesis; a counted one leaves by a test of words)
  const counted = [...tk.matchAll(/\(loop \$\S*/g)].map(m => { let d = 0, j = m.index; do { d += tk[j] === '(' ? 1 : tk[j] === ')' ? -1 : 0; j++ } while (d > 0); return tk.slice(m.index, j) })
    .filter(l => /\(br_if \$\S+\s+\(i32\.ge_s/.test(l))
  ok(counted.length && counted.every(l => !/__wa\d+/.test(l)), 'the token count, read after its counted loop alone, is left as it is there')
})

// A count of matches in a loop whose passes nothing counts, read after it alone (setops' compare): the
// carrier would add a test a pass and the loop as written beside it, and its integer add is on no chain
// every pass extends. The same count as a statement of the loop's body, added every pass, is carried.
test('wide accumulator: an uncounted count no word of which the loop reads is carried where every pass adds it', () => {
  // (a cursor that is a Number: no word counts the passes)
  const tested = `export function f(n, p) { let c = 0, d = 0, i = 0.5; while (i < n) { if ((p ^ i) & 1) c++; else d += 2; i += 1 } return c * 3 + d }`
  const every = `export function f(n, p) { let c = 0, i = 0.5; while (i < n) { c += (p ^ i) & 1; i += 1 } return c * 3 }`
  for (const src of [tested, every]) {
    const want = oracle(src).f
    for (const optimize of levels(2, 3, 'speed')) {
      const got = jz(src, { optimize }).exports.f
      for (const [n, p] of [[0, 1], [5, 7], [100, 12345], [3.5, -1]]) is(got(n, p), want(n, p), `${optimize}: ${n} ${p}`)
    }
  }
  if (onKernel()) return
  const wat = (src) => funcWat(compile(src, { optimize: { level: 2, watr: false }, wat: true }), 'f')
  ok(!/\$__wa\d+/.test(wat(tested)), 'a count under a test: no carrier')
  ok(/\$__wa\d+/.test(wat(every)), 'a count every pass adds: carried')
})
