// A string's units compared as codes (src/compile/plan/unit-codes.js), the copy of a loop
// for a name that holds a string (plan/kind-split.js, its string arm), a `for…of` over a
// string as the walk of its units, and a string local decoded where it is declared
// (abi/string.js). Every scan answers as the host does, however the string is known: a
// parameter of any kind, one behind a `typeof` test, a function only strings reach, a
// local made by `String(x)`.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, belowOpt, onWasi } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'

// Each body reads the string `s` and a Number `x`, and answers a Number.
const SHAPES = {
  // a unit bound to a name, compared with literals and asked its code
  digits: `let t = 0
    for (let i = 0; i < s.length; i++) { const c = s[i]; if (c >= '0' && c <= '9') t = (t * 31 + (c.charCodeAt(0) - 48)) | 0 }
    return t`,
  // a unit compared where it is read
  direct: `let t = 0
    for (let i = 0; i < s.length; i++) {
      if (s[i] === ' ') t += 1
      else if (s[i] !== '"' && 'a' <= s[i] && s[i] < 'n') t += 100
      else if (s[i] > '~') t += 10000
    }
    return t`,
  // a scanner: a counter stepped by what it reads, a unit ahead and one behind
  tokens: `let i = 0, n = s.length, t = 0
    while (i < n) {
      const c = s[i]
      if (c === ' ') { i++; continue }
      if (c >= '0' && c <= '9') { let v = 0; while (i < n && s[i] >= '0' && s[i] <= '9') { v = (v * 10 + (s[i].charCodeAt(0) - 48)) % 100003; i++ } t = (t * 7 + v) | 0; continue }
      if (c === '"') { i++; while (i < n && s[i] !== '"') i++; i++; t = (t * 7 + 3) | 0; continue }
      if (s[i + 1] === '-' || s[i - 1] === 'x') t ^= 5
      t = (t * 7 + 1) | 0; i++
    }
    return t`,
  // a unit or the empty string, tested for truth
  peek: `let i = 0, n = s.length, t = 0
    while (i < n) {
      let c = i < n ? s[i] : ''
      i++
      if (c >= '0' && c <= '9') t = t * 10 % 1000003 + (c.charCodeAt(0) - 48)
      const d = i < n ? s[i] : ''
      if (d === '') t += 0.5
      if (!d) t += 0.25
      if (d) t += 2
      if (d > '') t += 4
      if (d === undefined) t += 8
      if (d != null) t += 16
      // (the empty string is below every unit, and has no code)
      if (d <= 'z' && d.charCodeAt(0) < 0) t += 0.03125
    }
    return t`,
  // a unit past either end is undefined
  ends: `let t = 0
    for (let i = -2; i < s.length + 2; i++) {
      const c = s[i]
      if (c === undefined) t += 1
      if (c == null) t += 10
      if (c !== undefined) t += 100
      if (c != null && c < 'm') t += 1000
      if (s[i] === undefined) t += 0.5
      if (!(c >= '0')) t += 0.125
      if (c) t += 0.0625
      if (undefined === c || null != c && c <= ' ') t += 0.03125
      if (c === null) t += 0.015625
    }
    return t`,
  // two units compared, where both may be undefined
  pairs: `let t = 0, n = s.length
    for (let i = 0; i < n; i++) {
      const a = s[i], b = s[n - 1 - i]
      if (a === b) t += 1
      if (a !== b) t += 10
      if (a < b) t += 100
      if (a >= b) t += 1000
      if (s[i] === s[i + 1]) t += 10000
      if (s[i + 1] !== s[i + 2]) t += 0.5
      const e = s[i + n], g = s[i + n + 1]
      if (e === g) t += 0.25
      if (e != g) t += 0.125
      if (e == s[i]) t += 0.0625
    }
    return t`,
  // a unit compared and kept as a string too
  kept: `let t = 0, out = ''
    for (let i = 0; i < s.length; i++) { const c = s[i]; if (c >= 'a' && c <= 'z') out += c; else if (c === ' ') t++ }
    return out.length * 100 + t + (out === '' ? 0.5 : out.charCodeAt(0) / 1000)`,
  // a unit written in a test, and one kept beside its code
  written: `let i = 0, t = 0, c
    while ((c = s[i++]) !== undefined) { if (c === ' ') t++; else if (c > 'm') t += 100 }
    let d, out = ''
    i = 0
    while (d = s[i++]) { if (d === '9') t += 10000 }
    let e
    i = 0
    while ((e = s[i]) !== undefined) { if (e >= '0' && e <= '9') out = out + e; i++ }
    // (a write that steps as it reads, its string read too: it is made once)
    let g
    i = 0
    while ((g = s[i++]) !== undefined) { if (g === 'a' || g > 'x') out = out + g }
    return t + i + out.length * 0.001`,
  // an index that is no integer reads no unit
  fractions: `const k = x * 0.5, j = x - 1
    let t = 0
    if (s[k] === 'a') t += 1
    if (s[k + 1] >= 'b') t += 10
    if (s[j * 0.5] !== 'a') t += 100
    if (s[k] === undefined) t += 1000
    const c = s[x / 4]
    if (c === 'b') t += 10000
    if (c) t += 0.5
    if (s[k] === s[j]) t += 0.25
    return t`,
  // an index that writes as it is read runs once
  stepped: `let k = 0, t = 0, n = 0
    const bump = () => { n++; return 0.5 }
    while (k < 4) {
      if (s[k += 0.5] === 'a') t += 1
      if (s[(k += 0.25) * 2] !== undefined) t += 10
      if (s[k + bump()] >= 'a') t += 100
      if (s[(n += 1) - x] === s[k * 2]) t += 1000
    }
    return t * 100 + k + n * 0.001`,
  // a counter that doubles past every Number, then is no Number at all
  doubled: `let i = 1, k = 1, t = 0
    for (let j = 0; j < 1100; j++) { i += i; k += k; if (j === 1090) k -= k }
    if (s[i] === undefined) t += 1
    if (s[k] === undefined) t += 2
    if (s[k] === 'a') t += 4
    i -= i
    if (s[i] === undefined) t += 8
    if (s[i] === 'a') t += 16
    return t`,
  // a key that is a string names a unit too; one written again after its test is asked again
  keys: `const k = x > 2 ? '1' : x
    let t = s[k] === 'b' ? 1 : 0
    let c = s[0]
    if (c >= '0') { c = s[(x | 0) + 90]; t += c.charCodeAt(0) }
    return t`,
  // a unit chosen as a value, and one written where its value is read
  chosen: `const c = s[x | 0], v = c || 'z'
    let d
    const w = (d = s[1])
    return (v === 'z' ? 1 : v === 'a' ? 2 : 3) + (d === 'b' ? 10 : 0) + (w === 'b' ? 20 : 0) + (c === 'a' ? 100 : 0)`,
  // a length changed after it is read, a string rebound to none after its test, a local that grows
  rebound: `let r = s
    if (typeof r !== 'string') return -2
    let n = r.length, t = 0
    if (x > 1) n = n - 2
    for (let i = 0; i < n; i++) if (r[i] === 'a') t++
    let w = r
    for (let k = 0; k < 2; k++) { for (let i = 0; i < w.length; i++) t += w.charCodeAt(i) & 3; w = w + 'ab' }
    r = x === 7 ? 42 : r
    for (let i = 0; i < r.length; i++) if (r[i] === 'a') t += 1000
    let q = s
    if (typeof q !== 'string') return -3
    const m = q.length
    if (x !== 3) q = x === 7 ? 42 : q + 'zz'
    for (let i = 0; i < m + 1; i++) if (q[i] === 'z') t += 100000
    return t`,
  // a binding a closure reads is the string it reads
  captured: `let t = 0
    const made = []
    for (let i = 0; i < s.length; i++) { const c = s[i]; made.push(() => c); if (c === 'a') t += 1 }
    for (let i = 0; i < made.length; i++) if (made[i]() === 'a') t += 10
    return t`,
  // the code of a unit read where it stands: a throw past the string's ends
  spot: `return s[x | 0].charCodeAt(0) * 2 + s[1].codePointAt(0)`,
  // an object's own charCodeAt is the program's code: it may write the string the scan reads
  method: `let w = s, t = 0
    const o = { charCodeAt: (k) => { w = ''; return 1 } }
    for (let i = 0; i < w.length; i++) { t += w.charCodeAt(i); if (i === 1) t += o.charCodeAt(i) * 1000 }
    return t`,
  // the code of a binding that holds no unit: NaN of the empty string, a throw of undefined
  codes: `const c = s[x | 0], d = x > 2 ? s[x | 0] : ''
    let t = d.charCodeAt(0)
    if (t !== t) t = -5
    return t * 1000 + c.charCodeAt(0) + (c.codePointAt(0) === c.charCodeAt() ? 0.5 : 0)`,
  // a switch over a unit
  cases: `let t = 0
    for (let i = 0; i < s.length; i++) {
      switch (s[i]) { case ' ': t += 1; break; case '1': case '2': t += 10; break; case '"': t += 100; default: t += 1000 }
    }
    return t`,
  // a binding a closure reads, and one written a string of two units: neither is held as a code
  free: `let t = 0
    for (let i = 0; i < s.length; i++) {
      let c = s[i]
      const g = () => c
      if (c === 'a') c = c + 'b'
      if (c === 'ab') t += 1
      if (g() === 'x') t += 10
      if (c >= '0') t += 100
    }
    return t`,
  // code points: a pair is one pass, compared as its code where the literal is below the surrogates
  points: `let n = 0, t = 0
    for (const ch of s) {
      n++
      if (ch >= '0' && ch <= '9') t = (t * 31 + ch.charCodeAt(0)) | 0
      else if (ch === ' ') continue
      else if (ch > 'z') t ^= ch.codePointAt(0)
      if (ch < '\\uFFFF') t += 3
      if (ch === '\\uD83D') t += 7
      if (ch > '') t += ch.charCodeAt(0) & 15
    }
    return n * 1000003 + t`,
  // a walk inside a walk, left by a label; a head that writes a name of the function
  walks: `let t = 0, ch
    outer: for (ch of s) {
      for (const d of s) { if (d === ch) { t++; continue outer } if (d > '9') break }
      t += 100
    }
    return t + (ch === undefined ? 0.5 : ch.length) + (ch == '3' ? 0.25 : 0)`,
  // a walk's string kept: its length, and the text it makes
  spelled: `let t = 0, out = ''
    for (const ch of s) { if (ch !== ' ') out += ch; t += ch.length; if (ch >= 'a') t += 10 }
    return out.length * 1000 + t + (out === s ? 0.5 : 0)`,
}

const NAMES = Object.keys(SHAPES)
const WRAPS = {
  'a parameter of any kind': (name, body) => `export let ${name} = (s, x) => { ${body} }`,
  'behind a typeof test': (name, body) => `export let ${name} = (s, x) => { if (typeof s !== 'string') return -1; ${body} }`,
  'a function only strings reach': (name, body) => `const ${name}_ = (s, x) => { ${body} }\nexport let ${name} = (a, x) => ${name}_('' + a, x) + ${name}_('12a 9', x) * 3`,
  'a local made by String': (name, body) => `export let ${name} = (a, x) => { const s = String(a); ${body} }`,
}
const module_ = (wrap) => NAMES.map(name => wrap(name, SHAPES[name])).join('\n')

const LONG = 'x12-y3 "b q" 99 zz 12345 \u00e9\u0967 '.repeat(40)
const STRINGS = ['', 'a', '7', 'aa', '123', 'x12-y3 abc 99 zz', '  "q u" 2 "', 'ab\u{1F600}9\uD83Dz\uDE00\u0967\u09683', '\uFFFF\uE000~', 'a\u0000b\u00007\u0000', LONG]
const NUMBERS = [0, 1, 2, 3, 4, 7, -1, 2.5, 0.5, NaN, 1e10, -0]
const attempt = (f) => { try { return f() } catch { return 'throws' } }

for (const [how, wrap] of Object.entries(WRAPS)) test(`unit codes: every scan answers as the host does, ${how}`, () => {
  const src = module_(wrap), host = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = run(src, { optimize })
    for (const name of NAMES) {
      for (const s of STRINGS) is(attempt(() => m[name](s, 2)), attempt(() => host[name](s, 2)), `${name}(${JSON.stringify(s.slice(0, 24))}, 2) at ${optimize}`)
      for (const x of NUMBERS) is(attempt(() => m[name]('ab-a9 b', x)), attempt(() => host[name]('ab-a9 b', x)), `${name}('ab-a9 b', ${x}) at ${optimize}`)
    }
  }
})

// What is no string takes the loop as written: an array of strings reads as text too.
test('unit codes: a name that holds no string runs the loop as written', () => {
  if (onWasi()) return
  const src = module_(WRAPS['a parameter of any kind']), host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const m = run(src, { optimize })
    for (const name of ['digits', 'direct', 'tokens', 'ends', 'cases', 'points', 'walks'])
      for (const v of [['1', 'a', ' ', '22', '9'], []])
        is(attempt(() => m[name](v, 2)), attempt(() => host[name](v, 2)), `${name}(${JSON.stringify(v)}) at ${optimize}`)
  }
})

// The scans themselves: no string is made, compared or asked for in the loop.
// (from the first loop on: a length may be asked once ahead of it. A throw is no work of the scan, and
// a remainder of two Numbers is the runtime's)
const calls = (text, name) => { const f = funcWat(text, name), at = f.indexOf('(loop '); return at < 0 ? -1 : (f.slice(at).match(/\(call \$(?!__throw_|__rem\b)/g) || []).length }
test('unit codes: a scan of a string compares no strings', () => {
  if (belowOpt(2)) return
  const scan = (body) => `const scan = (s, x) => { ${body} }\nexport let f = (a, x) => scan('' + a, x) + scan('12a', x)`
  for (const name of ['digits', 'direct', 'tokens', 'peek', 'cases']) {
    const src = scan(SHAPES[name])
    for (const optimize of levels(2, 3, 'speed')) {
      is(calls(wat(src, { optimize }), 'scan'), 0, `${name}: no call in the scan at ${optimize}`)
      ok(calls(wat(src, { optimize: { level: optimize, unitCodes: false } }), 'scan') > 0, `${name}: calls with the pass off at ${optimize}`)
    }
  }
})

test('unit codes: a for…of over a string makes no array of it', () => {
  if (belowOpt(2)) return
  const src = `const scan = (s) => { let n = 0; for (const ch of s) { if (ch === 'a') n++ } return n }\nexport let f = (a) => scan('' + a) + scan('12a')`
  for (const optimize of levels(2, 3, 'size', 'speed')) {
    ok(!/\(call \$__(alloc|char_at|iter_arr|it_arr)/.test(funcWat(wat(src, { optimize }), 'scan')), `the walk reads the string at ${optimize}`)
    ok(/\(call \$__(alloc|char_at|iter_arr|it_arr)/.test(funcWat(wat(src, { optimize: { level: optimize, unitCodes: false } }), 'scan')), `an array of its code points with the pass off at ${optimize}`)
  }
})

// A name of any kind: the loop twice, the copy over a string behind `typeof`; behind a test of the
// function's own, the copy alone.
test('unit codes: a loop reading a name that may hold a string is copied for where it does', () => {
  if (belowOpt(2)) return
  const loops = (src, optimize) => (funcWat(wat(src, { optimize }), 'f').match(/\(loop /g) || []).length
  const body = `let t = 0; const n = s.length; for (let i = 0; i < n; i++) { if (s[i] === ' ') t++ } return t`
  const open = `export let f = (s) => { ${body} }`, guarded = `export let f = (s) => { if (typeof s !== 'string') return -1; ${body} }`
  const alone = { level: 2, splitCharScan: false, specializeLoops: false, unswitchStringRepLoop: false, versionIntegralLoops: false, countedLoops: false, wideAccumulator: false }, scalar = { ...alone, vectorizeLaneLocal: false }
  is(loops(open, scalar), 2, 'the loop and its copy over a string')
  is(loops(open, { ...scalar, splitLoopKinds: false }), 1, 'the loop alone with the copies off')
  is(loops(guarded, scalar), 1, 'the copy alone behind the function\'s own test')
  const walk = `export let f = (s) => { let t = 0; for (const ch of s) { if (ch === ' ') t++ } return t }`
  ok(loops(walk, scalar) > loops(walk, { ...scalar, splitLoopKinds: false }), 'a for…of over the name: the walk of a string beside the loop as written')
  // the length read before the loop is the string's in the copy: its counter and bound are words
  const text = funcWat(wat(open, { optimize: alone }), 'f')
  ok(/\(loop \$\S+ \(br_if \$\S+ \(i32\.ge_s \(local\.get \$\S*i\S*k\d+\) \(local\.get /.test(text.replace(/\s+/g, ' ')), 'the copy counts to the string\'s length, a word')
})

// A `charCodeAt` of what may be no string is the program's code or the host's: it may change the string a
// scan reads, so the scan's reads past it are tested against the string's length again.
test('unit codes: a charCodeAt of what is no string may change the string the scan reads', () => {
  if (onWasi()) return
  const src = `let W = ''
    export let set = (v) => { W = v }
    export let scan = (o) => { let t = 0; for (let i = 0; i < W.length; i++) { t += W.charCodeAt(i); if (i === 1) t += o.charCodeAt(i) * 1000 } return t }`
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const m = run(src, { optimize }), host = oracle(src)
    for (const text of ['abcdef', 'x', 'h\u00e9llo w\u00f6rld', LONG]) for (const next of ['q', '', 'zz' + text]) {
      m.set(text); host.set(text)
      is(m.scan({ charCodeAt: () => { m.set(next); return 1 } }), host.scan({ charCodeAt: () => { host.set(next); return 1 } }), `${JSON.stringify(text.slice(0, 12))} then ${JSON.stringify(next.slice(0, 6))} at ${optimize}`)
    }
  }
})

test('unit codes: a string local decodes where it is declared', () => {
  if (belowOpt(2)) return
  const src = `export let f = (x) => { const s = String(x); let t = 0; for (let i = 0; i < s.length; i++) t = (t + s.charCodeAt(i)) | 0; return t }`
  // (watr off: the local's own name stays readable)
  const decoded = (optimize) => /\(local \$s\$cc\w+ i(32|64)\)/.test(funcWat(wat(src, { optimize: { ...optimize, watr: false } }), 'f'))
  ok(decoded({ level: 2 }), 'its form and data are locals')
  ok(!decoded({ level: 2, stringLocals: false }), 'none with the pass off')
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'speed')) for (const v of ['', 'abc', LONG, 12.5]) is(run(src, { optimize }).f(v), host.f(v), `f(${JSON.stringify(String(v).slice(0, 12))}) at ${optimize}`)
})

// A closure's body had no step that fills a string local's decoding: the local read there, in a
// function an object's field holds, decoded to no length, and a loop over its units ran no round.
// Its body fills the places as a named function's does (abi/string.js fillStringDecls).
test('unit codes: a string local in a function an object holds reads its units', () => {
  const body = `const s = args[0]; let c = 0; for (let i = 0; i < s.length; i++) c += s.charCodeAt(i)`
  const srcs = {
    'stored to a module binding': `let h = 5\nconst con = { log: (...args) => { ${body}; h = c } }\nexport let f = (t) => { con.log('ab'); return h }`,
    'returned': `const con = { log: (...args) => { ${body}; return c } }\nexport let f = (t) => con.log('ab')`,
    'a long string': `const con = { log: (...args) => { ${body}; return c } }\nexport let f = (t) => con.log('a string longer than eight')`,
    'the argument\'s': `const con = { log: (...args) => { ${body}; return c } }\nexport let f = (t) => con.log(t)`,
    'a closure a function returns': `const mk = () => (...args) => { ${body}; return c }\nexport let f = (t) => { const g = mk(); return g('xyz') + g(t) }`,
  }
  for (const [what, src] of Object.entries(srcs)) {
    const host = oracle(src)
    for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) for (const t of ['ab', LONG]) is(run(src, { optimize }).f(t), host.f(t), `${what}, at ${optimize}, f(${JSON.stringify(t.slice(0, 8))})`)
  }
  if (belowOpt(2)) return
  // (watr off: the local's own name stays readable) the closure decodes its string once, where it declares it
  const text = wat(srcs['a closure a function returns'], { optimize: { level: 2, watr: false } }), at = text.search(/\(func \$[^\s()]*closure\d+/)
  ok(at >= 0 && /\(local\.set \$s\S*\$cclen\s+\((?!local\.get \$s\S*\$cclen)/.test(text.slice(at)), 'its length is read once, where the body declares the string')
})

// `c ??= v` of a text that is never nullish leaves `c` alone as a statement. Held as its code, the binding is declared
// under the code's name, and the mention nobody reads named one that was gone.
test('unit codes: a name that stands alone as a statement', () => {
  const src = `export let f = (n) => { let c = n ? 'a' : 'b'; c ??= 'z'; for (c; n > 1; c) n--; if (n) c; n && c; return (c === 'a') + ',' + n }`
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) for (const n of [0, 1, 4]) is(run(src, { optimize }).f(n), host.f(n), `f(${n}) at ${optimize}`)
})

// A call's arguments are a list (ast.js isArgList), each of them read, where the parts of a sequence but its last are
// not: a unit compared and passed ahead of another argument was the number 0. A function for each: a second read of the
// unit hides what the first lost. (argument-places-population.js: every kind of value in every place.)
test('unit codes: a unit passed ahead of another argument', () => {
  const src = `const two = (a, b) => a + ':' + b, again = (a, b, n) => n > 0 ? again(a, b, n - 1) : a + ':' + b
    export let push = (s) => { const r = []; for (let i = 0; i < s.length; i++) { const c = s[i]; if (c !== ' ') r.push(c, i) } return r.join() }
    export let set = (s) => { const m = new Map(); for (let i = 0; i < s.length; i++) { const c = s[i]; if (c !== ' ') m.set(c, i) } return m.get('a') * 10 + m.size }
    export let call = (s) => { let r = ''; for (let i = 0; i < s.length; i++) { const c = s[i]; if (c !== ' ') r += again(c, i, 2) + two(c, i) } return r }
    export let chosen = (s) => { const r = []; for (let i = 0; i < 9; i++) { const c = s[i]; r.push(i, c ? c : '?', c || '-', 1) } return r.join() }
    export let within = (s) => { const r = []; let n = 0; for (let i = 0; i < s.length; i++) { const c = s[i]; if (c !== ' ') r.push((n++, c), (c, i)) } return r.join() + n }`
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const own = run(src, { optimize })
    for (const f of ['push', 'set', 'call', 'chosen', 'within']) is(own[f]('ab ca'), host[f]('ab ca'), `${f} at ${optimize}`)
  }
})
