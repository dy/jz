// The passes that do nothing (src/optimize/vectorize/idle.js): a loop that acts only where something it reads says so
// asks a strip of passes at once. A strip where no pass acts is stepped over; the loop as written runs from the first
// that does to the strip's end, and the strips go on from there.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onKernel } from './_matrix.js'
import { agree, oracle, run, wat, jzWat } from './util.js'

const scans = (src, optimize = 3) => /__again/.test(wat(src, { optimize }))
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

test('idle passes: what the last pass found is read past a strip stepped over', () => {
  const src = `const a = new Uint8Array(64)
const walk = (i, n) => { let s = 0; for (let k = i; k < n && k < i + 5; k++) s = (s * 31 + a[k] + k) | 0; return s }
export let f = (at, n) => {
  a.fill(3)
  if (at >= 0) a[at] = 1
  let saved = 77, seen = -5, h = 0
  for (let i = 0; i < n; i++) {
    saved = a[i] === 1 ? 1 : 0
    seen = a[i] * 4 + i
    if (saved) h = (h * 33 + walk(i, n)) | 0
  }
  return h * 65536 + seen * 128 + saved
}`
  ok(scans(src), 'the passes are asked in lanes')
  const built = builds(src)
  for (const at of [-1, 0, 15, 16, 31, 63]) for (const n of [0, 1, 15, 16, 17, 32, 33, 64]) check(built, [at, n], `a mark at ${at} of ${n}`)
})

test('idle passes: outer counter copies keep fractional and wide bounds exact', () => {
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

test('idle passes: outer copies preserve nested transfers and captured counters', () => {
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

test('idle passes: a sparse byte guard over a walk', () => {
  const src = scan({})
  ok(scans(src), 'the passes are asked in lanes')
  const built = builds(src)
  for (const d of DENSITIES) for (const n of SIZES) check(built, [d, n], `bytes(${d}, ${n})`)
})

test('idle passes: work that marks elements ahead is seen as the scalar loop sees it', () => {
  // The body marks the next element (the same span) and one forty ahead (a later span).
  const src = scan({ guard: 'a[i] === 1', work: 'if (i + 1 < N) a[i + 1] = 1 - a[i + 1]; if (i + 40 < N) a[i + 40] = 1', from: 0 })
  ok(scans(src), 'the passes are asked in lanes')
  const built = builds(src)
  for (const d of [0, 1, 5, 16, 97, 300]) for (const n of [0, 16, 17, 100, 700]) check(built, [d, n], `marking(${d}, ${n})`)
})

test('idle passes: signed and wider elements, ordered and bare tests', () => {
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

// (a row's tests share `r + x`, which the numbering keeps in a temp the first test's address tees)
test('idle passes: a condition whose parts share their index', () => {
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
  ok(scans(src), 'the passes are asked in lanes')
  ok(/\.bitmask/.test(wat(src, { optimize: 'speed' })), 'and at speed')
  const built = builds(src)
  for (const d of [0, 1, 2, 3, 16, 17, 41]) for (const w of [0, 1, 2, 16, 17, 18, 33, 39]) check(built, [d, w], `rows(${d}, ${w})`)
})

test('idle passes: a value chosen, or a counter the act moves, is the loop as written', () => {
  const light = `export let f = (density, n) => {
  const a = new Uint8Array(700)
  for (let i = 0; i < 700; i++) a[i] = density > 0 && i % density === 0 ? 1 : 0
  let h = 0
  for (let i = 1; i < n; i++) if (a[i] === 1 && a[i - 1] === 0) h = (h * 33 + i) | 0
  return h
}`
  ok(!scans(light), 'an update is chosen without a branch')
  const lit = builds(light)
  for (const d of [0, 1, 7]) for (const n of [0, 17, 700]) check(lit, [d, n], `light(${d}, ${n})`)
  const skips = scan({ guard: 'a[i] === 1', work: 'i += 2', from: 0 })
  ok(!scans(skips), 'the work moves the counter')
  const skipped = builds(skips)
  for (const d of [0, 3, 97]) for (const n of [0, 17, 700]) check(skipped, [d, n], `skip(${d}, ${n})`)
})

test('idle passes: an act may leave the loop', () => {
  for (const [work, name] of [['if (h === 12345) break', 'a break some acts take'], ['if (i > 200) break', 'a break'], ['if (h < -2000000000) return i', 'a return']]) {
    const src = scan({ guard: 'a[i] === 1', work, from: 0 })
    ok(scans(src), `${name}: the passes are asked in lanes`)
    const built = builds(src)
    for (const d of [0, 3, 97]) for (const n of [0, 17, 700]) check(built, [d, n], `${name} (${d}, ${n})`)
  }
})

// (the last, a search a pass has done nothing before it leaves; each at an element no pass has, at the ends of a strip,
// and beside another of the same)
const SEARCHES = [
  ['the first', `for (let i = 0; i < n; i++) if (a[i] === m) return i
  return -1`],
  ['the last', `for (let i = n - 1; i >= 0; i--) if (a[i] === m) return i
  return -1`],
  ['a break', `let i = 0
  for (; i < n; i++) if (a[i] === m) break
  return i`],
  ['the first that differs', `let i = 0
  while (i < n) { if (a[i] !== b[i]) break; i++ }
  return i`],
  ['every pass goes on', `let c = 0
  for (let i = 0; i < n; i++) { if (a[i] !== m) continue; c = c * 5 + i; if (c > 400) return c }
  return -c`],
  ['one of two', `for (let i = 0; i < n; i++) { if (a[i] === m) return i; if (b[i] > 200) return -i }
  return 1000`],
]
test('idle passes: a search leaves at its element', () => {
  for (const [ctor, m] of [['Uint8Array', 9], ['Int16Array', -300], ['Int32Array', 100000], ['Float32Array', 0.5], ['Float64Array', 0.1]]) for (const [name, body] of SEARCHES) {
    const src = `const a = new ${ctor}(80), b = new ${ctor}(80)
const look = (n, m) => { ${body} }
export let f = (at, n, m) => { a.fill(2); b.fill(2); if (at >= 0) { a[at] = m; if (at < 60) a[at + 9] = m }; return look(n, m) }`
    if (name !== 'every pass goes on' && (ctor === 'Uint8Array' || ctor === 'Int16Array')) ok(scans(src), `${name} of ${ctor} is asked in lanes`)
    const built = builds(src)
    for (const at of [-1, 0, 7, 15, 16, 40, 79]) for (const n of [0, 1, 16, 17, 47, 80]) check(built, [at, n, m], `${name} of ${ctor} (${at}, ${n})`)
  }
})

// (rows longer than the passes the strips ever step aside for, 256 at once: marked throughout, nowhere, in runs that
// open and close, thinning out; bounds at and beside the ends of a strip and of the passes run aside)
const ASIDE_ROWS = [['none', 'false'], ['every', 'true'], ['one in two', 'i % 2 === 0'], ['one in nine', 'i % 9 === 4'], ['a run, then none', 'i < 700'], ['none, then a run', 'i > 700'], ['runs', '(i >> 7) % 3 === 0'], ['thinning', 'i % (1 + (i >> 5)) === 0']]
test('idle passes: strips step aside where most passes act, and are tried again', () => {
  const LOOPS = [
    ['a bin', 'for (let i = 0; i < n; i++) if (a[i] < m) c[k[i]]++'],
    ['a bound that is reached', 'for (let i = 0; i <= n - 1; i++) if (a[i] < m) c[k[i]] += i'],
    ['a bound beside the counter', 'for (let i = 0; i + 1 < n; i++) if (a[i + 1] < m) c[k[i]] += i'],
    ['down', 'for (let i = n - 1; i >= 0; i--) if (a[i] < m) c[k[i]] += i'],
    ['a way out', 'for (let i = 0; i < n; i++) if (a[i] < m) { c[k[i]]++; if (c[k[i]] > 90) break }'],
    ['the element read next', 'for (let i = 0; i < n; i++) if (a[i] < m) { c[k[i]]++; if (i + 3 < n) a[i + 3] = (i & 4) === 0 ? 0 : 9 }'],
  ]
  let aside = 0
  for (const [ctor, m] of [['Uint8Array', 5], ['Int32Array', 5], ['Float64Array', 5.5]]) for (const [name, loop] of LOOPS) {
    const src = `const N = 2100, a = new ${ctor}(N), k = new Int32Array(N), c = new Int32Array(256)
const set = (row) => { for (let i = 0; i < N; i++) { k[i] = ((i * 37) >> 3) & 255; a[i] = ${ASIDE_ROWS.map(([, on], r) => `row === ${r} ? (${on} ? 0 : 9)`).join(' : ')} : 9 } c.fill(0) }
const pass = (n, m) => { ${loop} }
export let f = (row, n, m) => { set(row); pass(n, m); let h = 0; for (let i = 0; i < 256; i++) h = (h * 31 + c[i]) | 0; for (let i = 0; i < N; i++) h = (h * 31 + a[i]) | 0; return h }`
    if (/i32\.popcnt/.test(wat(src, { optimize: 'speed' }))) aside++
    const built = builds(src)
    for (let row = 0; row < ASIDE_ROWS.length; row++) for (const n of [0, 3, 16, 17, 255, 256, 257, 271, 273, 1000, 2099, 2100]) check(built, [row, n, m], `${name} of ${ctor}, ${ASIDE_ROWS[row][0]}, ${n}`)
  }
  if (!onKernel()) ok(aside >= 6, `${aside} of 18 loops step aside`)
})

test('idle passes: a strip that asks nothing the passes change is no strip', () => {
  // six planes no pass moves, and what is inside them acts: every strip would be left at its first pass
  const src = `const N = 400, x = new Float64Array(N), out = new Int32Array(N), p = new Float64Array(6)
export let f = (n, at) => { for (let i = 0; i < 6; i++) p[i] = i - at; for (let i = 0; i < N; i++) { x[i] = i * 0.5; out[i] = 0 }
  let c = 0
  for (let i = 0; i < n; i++) { if (p[0] > 0) continue; if (p[5] < 0) continue; out[c] = i; c++; x[c] = x[i] * 0.5 }
  let h = c; for (let i = 0; i < N; i++) h = h * 7 % 100003 + out[i] + x[i]; return h }`
  ok(!scans(src, 'speed'), 'planes that stand through the loop')
  const built = builds(src)
  for (const n of [0, 1, 17, 400]) for (const at of [-1, 0, 2, 5, 6]) check(built, [n, at], `${n} beside ${at}`)
})

// A Number every pass compares its words with is compared in the words' own lanes: at any value a Number has.
test('words in lanes against a Number: every relation, either way round, whatever the Number', () => {
  const NUMBERS = [0, -0, 1, -1, 0.5, -0.5, 6.999, 7, 7.001, -7, 127, 127.5, 128, -128, -128.5, -129, 255, 255.5, 256, 32767, 32768, -32768, -32769, 65535, 65535.5, 65536, 2147483647, 2147483647.5, 2147483648, -2147483648, -2147483649, 4294967295, 4294967296, 1e300, -1e300, 5e-324, Infinity, -Infinity, NaN]
  for (const [ctor, values] of [['Uint8Array', [0, 1, 7, 127, 128, 255]], ['Int8Array', [0, 1, 7, -7, 127, -128, -1]], ['Uint16Array', [0, 1, 7, 32767, 32768, 65535]], ['Int16Array', [0, 1, -1, 7, 32767, -32768]], ['Int32Array', [0, 1, -1, 7, 2147483647, -2147483648]], ['Uint32Array', [0, 1, 7, 2147483647, 2147483648, 4294967295]]]) {
    const src = `const a = new ${ctor}(37), o = new Int32Array(37), V = [${values}]
for (let i = 0; i < 37; i++) a[i] = V[i % V.length]
export let f = (x, n) => {
  let h = 0
  ${['<', '<=', '>', '>=', '===', '!=='].map((r, k) => `for (let i = 0; i < n; i++) o[i] = a[i] ${r} x ? ${k + 2} : 1
  for (let i = 0; i < n; i++) h = (h * 31 + o[i]) | 0
  for (let i = 0; i < n; i++) o[i] = x ${r} a[i] ? ${k + 3} : 1
  for (let i = 0; i < n; i++) h = (h * 31 + o[i]) | 0`).join('\n  ')}
  return h
}`
    ok(new RegExp(`i${{ 1: '8x16', 2: '16x8', 4: '32x4' }[globalThis[ctor].BYTES_PER_ELEMENT]}\\.(?:[lg][te](?:_[su])?|eq|ne)`).test(wat(src, { optimize: 'speed' })), `${ctor} is compared in lanes of its own`)
    // (each call writes every element anew: one instance answers all of them)
    const js = oracle(src).f
    for (const optimize of levels(0, 2, 3, 'size')) {
      const { f } = run(src, { optimize })
      for (const x of NUMBERS) is(f(x, 37), js(x, 37), `${ctor} against ${Object.is(x, -0) ? '-0' : x} at ${optimize}`)
    }
  }
})
