// Prefilter (vectorize/prefilter.js): a scan loop's first test runs on a whole
// span of lanes; spans where no lane holds are stepped over, and the loop's own
// statement runs from the first lane that holds to the end of its span.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { compile as compileWat } from 'watr'
import { tryPrefilter } from '../src/optimize/vectorize/prefilter.js'
import { levels } from './_matrix.js'
import { agree, oracle, run, wat, jzWat } from './util.js'

const scans = src => /\.bitmask/.test(wat(src, { optimize: 3 }))
// The source built once at each level this leg owns; `check` asks each input of a
// fresh instance of every build what it asks Node.
const builds = src => levels(0, 2, 3, 'size').map(optimize => [optimize, jzWat(src, { optimize })])
const check = (built, args, name) => {
  for (const [optimize, b] of built) agree(b, 'f', args, undefined, `${name} at ${optimize}`)
}

// `density` marks every density-th element; the walk behind the guard is the heavy work.
const scan = ({ ctor = 'Uint8Array', mark = 1, guard = 'a[i] === 1 && a[i - 1] === 0', work = '', from = 1 }) => `const N = 700
const walk = (a, i, n) => {
  let s = 0
  for (let k = i; k < n && k < i + 5; k++) s = (s * 31 + a[k] + k) | 0
  return s
}
export let f = (density, n) => {
  const a = new ${ctor}(N)
  for (let i = 0; i < N; i++) a[i] = density > 0 && i % density === 0 ? ${mark} : 0
  let h = 0
  for (let i = ${from}; i < n; i++) {
    if (${guard}) {
      h = (h * 33 + walk(a, i, n)) | 0
      ${work}
    }
  }
  for (let i = 0; i < N; i++) h = (h * 31 + a[i]) | 0
  return h
}`

const SIZES = [0, 1, 2, 15, 16, 17, 18, 32, 33, 47, 100, 699, 700]
const DENSITIES = [0, 1, 2, 3, 16, 17, 97]

test('prefilter: skipped spans retain the saved false predicate', () => {
  const build = vector => {
    const get = name => ['local.get', name], num = n => ['i32.const', n]
    const stmt = ['if', ['if', ['result', 'i32'],
      ['local.tee', '$saved', ['i32.eq', ['i32.load8_u', get('$i')], num(1)]],
      ['then', num(1)], ['else', get('$saved')]], ['then', ['call', '$work']]]
    const loop = ['block', '$done', ['loop', '$loop',
      ['br_if', '$done', ['i32.ge_s', get('$i'), get('$n')]], stmt,
      ['local.set', '$i', ['i32.add', get('$i'), num(1)]], ['br', '$loop']]]
    const lifted = vector ? tryPrefilter({ incVar: '$i', bound: get('$n'), boundLocal: '$n', body: [stmt], preamble: [], blockNode: loop }, new Map(), { next: 0 }) : null
    if (vector) ok(lifted, 'the saved-predicate form is recognized')
    const module = ['module', ['memory', ['export', '"memory"'], '1'], ['func', '$work'],
      ['func', '$f', ['export', '"f"'], ['param', '$n', 'i32'], ['result', 'i32'],
        ['local', '$i', 'i32'], ['local', '$saved', 'i32'], ...(lifted?.newLocalDecls ?? []),
        ['local.set', '$saved', num(77)], lifted?.wrapper ?? loop, get('$saved')]]
    return new WebAssembly.Instance(new WebAssembly.Module(compileWat(module))).exports
  }
  const scalar = build(false), vector = build(true)
  for (const marks of [[], [0], [15], [16], [31], [0, 16, 32]]) {
    for (const instance of [scalar, vector]) {
      const bytes = new Uint8Array(instance.memory.buffer)
      bytes.fill(0)
      for (const i of marks) bytes[i] = 1
    }
    for (const n of [0, 1, 15, 16, 17, 32, 33]) is(vector.f(n), scalar.f(n), `${marks}: n=${n}`)
  }
})

test('prefilter: outer counter copies keep fractional and wide bounds exact', () => {
  const src = `export function f(n) {
    const a=new Uint8Array([1,2,3,4]);let sum=0,count=0;
    for(let i=0;i<n;i++) {
      for(let j=0;j<2;j++) sum+=a[i]+j;
      count++;if(i===2)break;
    }
    return [sum,count];
  }`
  const built = builds(src)
  for (const n of [0, -0, -1, 0.5, 1, 2.5, 3, NaN, Infinity, -Infinity, 2147483648, 4294967296, '2.5'])
    check(built, [n], `outer bound ${n}`)
})

test('prefilter: outer copies preserve nested transfers and captured counters', () => {
  for (const capture of [false, true]) {
    const src = `export function f(n,mode){let sum=0;${capture ? 'let seen=()=>-1;' : ''}
      for(let i=0;i<n;i++) {
        ${capture ? 'seen=()=>i;' : ''}
        for(let j=0;j<3;j++){if(j===1)continue;sum+=i+j;}
        if(mode===1&&i===1)break;
        if(mode===2&&i===1)return [sum,i];
        if(i===3)break;
      }
      return [sum,${capture ? 'seen()' : '-1'}];
    }`
    const js=oracle(src).f
    for (const optimize of levels(0,2,3,'size')) {
      const f=run(src,{optimize}).f
      for(const n of [0,0.5,2,4,4294967296]) for(const mode of [0,1,2])
        is(f(n,mode),js(n,mode), `capture=${capture}, n=${n}, mode=${mode}, O${optimize}`)
    }
  }
})

test('prefilter: a sparse byte guard over heavy work scans by spans', () => {
  const src = scan({})
  ok(scans(src), 'the first test runs on lanes')
  const built = builds(src)
  for (const d of DENSITIES) for (const n of SIZES) check(built, [d, n], `bytes(${d}, ${n})`)
})

test('prefilter: work that marks elements ahead is seen as the scalar loop sees it', () => {
  // The body marks the next element (the same span) and one forty ahead (a later span).
  const src = scan({ guard: 'a[i] === 1', work: 'if (i + 1 < N) a[i + 1] = 1 - a[i + 1]; if (i + 40 < N) a[i + 40] = 1', from: 0 })
  ok(scans(src), 'the first test runs on lanes')
  const built = builds(src)
  for (const d of [0, 1, 5, 16, 97, 300]) for (const n of [0, 16, 17, 100, 700]) check(built, [d, n], `marking(${d}, ${n})`)
})

test('prefilter: signed and wider elements, ordered and bare tests', () => {
  const cases = [
    { ctor: 'Int8Array', mark: -7, guard: 'a[i] === -7 && i > 2', from: 0 },
    { ctor: 'Int8Array', mark: -7, guard: 'a[i] < -3 && i > 2', from: 0 },
    { ctor: 'Uint8Array', mark: 200, guard: 'a[i] > 100 && i > 2', from: 0 },
    { ctor: 'Uint16Array', mark: 40000, guard: 'a[i] >= 40000 && i > 2', from: 0 },
    { ctor: 'Int16Array', mark: -300, guard: 'a[i] !== 0 && i > 2', from: 0 },
    { ctor: 'Int32Array', mark: -100000, guard: 'a[i] === -100000 && i > 2', from: 0 },
    { ctor: 'Uint8Array', mark: 9, guard: 'a[i] && i > 2', from: 0 },
    { ctor: 'Uint8Array', mark: 9, guard: '3 < a[i] && i > 2', from: 0 },
  ]
  for (const c of cases) {
    const src = scan(c)
    ok(scans(src), `${c.ctor} ${c.guard} runs on lanes`)
    const built = builds(src)
    for (const d of [0, 1, 7, 64]) for (const n of [0, 5, 16, 33, 700]) check(built, [d, n], `${c.ctor} ${c.guard} (${d}, ${n})`)
  }
})

// A row's tests share their index (`r + x`): the numbering keeps it in a temp the first test's
// address tees (`a + (tee t (r + x))`), which is still the element `x` steps by one. Read only
// where the tee stood at the top, it kept trace's pixel scan scalar, at twice the time.
test('prefilter: a first test whose index the guard\'s other tests share scans by spans', () => {
  const src = `const W = 40, H = 6
const walk = (a, i, n) => {
  let s = 0
  for (let k = i; k < n && k < i + 5; k++) s = (s * 31 + a[k] + k) | 0
  return s
}
export let f = (density, w) => {
  const a = new Uint8Array(W * H), seen = new Uint8Array(W * H)
  for (let i = 0; i < W * H; i++) a[i] = density > 0 && i % density === 0 ? 1 : 0
  let h = 0
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < w; x++)
    if (a[y * W + x] === 1 && a[y * W + x - 1] === 0 && seen[y * W + x] === 0) {
      seen[y * W + x] = 1
      h = (h * 33 + walk(a, y * W + x, W * H) + x) | 0
    }
  for (let i = 0; i < W * H; i++) h = (h * 31 + seen[i]) | 0
  return h
}`
  ok(scans(src), 'the first test runs on lanes')
  ok(/\.bitmask/.test(wat(src, { optimize: 'speed' })), 'and at speed')
  const built = builds(src)
  for (const d of [0, 1, 2, 3, 16, 17, 41]) for (const w of [0, 1, 2, 16, 17, 18, 33, 39]) check(built, [d, w], `rows(${d}, ${w})`)
})

test('prefilter: light work, a break, or a written counter keeps the scalar loop', () => {
  const light = `export let f = (density, n) => {
  const a = new Uint8Array(700)
  for (let i = 0; i < 700; i++) a[i] = density > 0 && i % density === 0 ? 1 : 0
  let h = 0
  for (let i = 1; i < n; i++) if (a[i] === 1 && a[i - 1] === 0) h = (h * 33 + i) | 0
  return h
}`
  ok(!scans(light), 'an update is not heavy work')
  const lit = builds(light)
  for (const d of [0, 1, 7]) for (const n of [0, 17, 700]) check(lit, [d, n], `light(${d}, ${n})`)
  const breaks = scan({ guard: 'a[i] === 1', work: 'if (h === 12345) break', from: 0 })
  ok(!scans(breaks), 'a break leaves the loop from inside the work')
  const broken = builds(breaks)
  for (const d of [0, 3, 97]) for (const n of [0, 17, 700]) check(broken, [d, n], `break(${d}, ${n})`)
  const skips = scan({ guard: 'a[i] === 1', work: 'i += 2', from: 0 })
  ok(!scans(skips), 'the work moves the counter')
  const skipped = builds(skips)
  for (const d of [0, 3, 97]) for (const n of [0, 17, 700]) check(skipped, [d, n], `skip(${d}, ${n})`)
})
