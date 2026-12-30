// A string a binding builds: `s += x` appends through the one reference to a buffer of the
// binding's own (module/string.js `__sb_append`), and every read of the binding that could keep its
// value reads it sealed (src/compile/string-builder.js), so a string a second value names never
// changes. Every answer here is the host's own: the reference is Node running the same source.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { funcWat, jz, oracle, wat } from './util.js'

const SWEEP = [0, 1, 2, 3, 'size', 'speed']
const agrees = (src, calls) => {
  const answers = (m) => calls.map(([name, ...args]) => m[name](...args))
  const want = answers(oracle(src))
  for (const optimize of levels(...SWEEP)) {
    const got = answers(jz(src, { optimize }).exports)
    calls.forEach(([name, ...args], k) => is(got[k], want[k], `O${optimize} ${name}(${args})`))
  }
}
const over = (names, ns) => names.flatMap(name => ns.map(n => [name, n]))

// Each function reads the build while it is built, by a way that keeps the value read (an
// array, a second binding, a call that stores its argument, a field, a Map's key, a slice, a
// conditional), then appends again: the value kept must be the one read.
const KEPT = `
  let held = ''
  const keep = (s) => { held = s; return s.length }
  const grown = (s, n) => { for (let i = 0; i < n; i++) s += '+'; return s }
  export let pushed = (n) => { const out = []; let s = ''; for (let i = 0; i < n; i++) { s += 'ab' + i; out.push(s) } return out.join('|') }
  export let copied = (n) => { let s = 'start:', t = ''; for (let i = 0; i < n; i++) { s += 'xy'; if (i === 2) t = s } s += 'end'; return t + '|' + s }
  export let passed = (n) => { let s = '', m = 0; for (let i = 0; i < n; i++) { s += 'item' + i; if (i === 1) m = keep(s) } return held + '|' + s + '|' + m }
  export let field = (n) => { const o = { v: '' }; let s = 'field-'; for (let i = 0; i < n; i++) { s += 'q'; if (i === 3) o.v = s } return o.v + '|' + s }
  export let listed = (n) => { let s = 'list of things'; const a = [s, s += '-more', s]; for (let i = 0; i < n; i++) s += '.'; return a.join('|') + '|' + s }
  export let teed = (n) => { let s = 'tee value ', t = ''; for (let i = 0; i < n; i++) t = (s += 'z'); s += '#'; return t + '|' + s }
  export let doubled = (n) => { let s = 'selfsame'; for (let i = 0; i < n && i < 6; i++) s += s; return s }
  export let selfKept = (n) => { let s = 'kept by its operand '; for (let i = 0; i < n; i++) s += keep(s); return held + '|' + s }
  export let selfLength = (n) => { let s = 'counts itself '; for (let i = 0; i < n; i++) s += s.length; return s }
  export let sliced = (n) => { let s = 'a string to slice '; for (let i = 0; i < n; i++) s += 'k'; const v = s.slice(2, 9), w = s.slice(0); s += 'tail'; return v + '|' + w + '|' + s }
  export let chosen = (n) => { let s = 'chosen string'; for (let i = 0; i < n; i++) s += 'c'; const t = n > 1 ? s : '', u = s || 'none'; s += '+'; return t + '|' + u + '|' + s }
  export let mapped = (n) => { const m = new Map(); let s = 'key'; for (let i = 0; i < n; i++) { s += 'k' + i; m.set(s, i) } let r = ''; for (const [k, v] of m) r += k + '=' + v + ';'; return r + m.has('keyk0') + m.has(s) }
  export let quoted = (n) => { let s = 'quoted text'; for (let i = 0; i < n; i++) s += 'q'; const t = \`<\${s}>\`; s += '!'; return t + '|' + s }
  export let twice = (n) => { let a = 'the caller keeps this'; const b = grown(a, n), c = grown(a, n + 1); return a + '|' + b + '|' + c }
  export let handed = (n) => { let a = 'handed on '; for (let i = 0; i < n; i++) a += 'h'; const b = grown(a, 3); a += '.'; return a + '|' + b }
  export let early = (n) => { let s = 'early '; for (let i = 0; i < n; i++) { s += 'e'; if (i === 4) return s + '|' + i } return s }
  export let last = (n) => { let s = 'in a finally '; try { return s } finally { for (let i = 0; i < n; i++) s += 'f' } }
  export let reset = (n) => { const out = []; let line = ''; for (let i = 0; i < n; i++) { line += 'w' + i; if (i % 3 === 2) { out.push(line); line = '' } } out.push(line); return out.join('/') }
  export let compared = (n) => { let s = 'cmp', hits = 0; for (let i = 0; i < n; i++) { s += 'x'; if (s === 'cmpxxx' || s > 'cmpxxxxxxxx') hits++ } return s + hits }
  export let shared = (n) => { let s = 'a closure reads this '; const read = () => s; for (let i = 0; i < n; i++) s += 'r'; const t = read(); s += '.'; return t + '|' + read() }
`
test('string build: a value read out of a build stays what it was', () => {
  agrees(KEPT, over(['pushed', 'copied', 'passed', 'field', 'listed', 'teed', 'doubled', 'selfKept', 'selfLength', 'sliced', 'chosen',
    'mapped', 'quoted', 'twice', 'handed', 'early', 'last', 'reset', 'compared', 'shared'], [0, 1, 2, 5, 9, 40]))
})

// A parameter is a build as a local is: the caller's string is not the callee's to write.
test('string build: a parameter appended to leaves the argument as it was', () => {
  const src = `
    const join = (s, t, n) => { for (let i = 0; i < n; i++) s += t; return s }
    export let pad = (s, n) => { while (s.length < n) s += ' '; return s + '|' }
    export let joined = (n) => { const a = 'x', b = 'a longer string', c = ''; return join(a, 'yz', n) + '|' + join(b, '', n) + '|' + join(c, 'é', n) + '|' + join(b, b, n) + '|' + a + b + c }
    export let both = (n) => { const a = 'left side of it'; let b = a; for (let i = 0; i < n; i++) b += '-'; return a + '|' + b }
  `
  agrees(src, [['pad', 'abc', 2], ['pad', 'abc', 9], ['pad', 'a longer string', 30], ['pad', '', 7], ...over(['joined', 'both'], [0, 1, 3, 20])])
})

// The head of a build is a string the binding holds: a number, a missing value, an array or a truth value joins as the text it
// converts to, once, whatever arm or round its first append stands in.
test('string build: a head that is no string yet', () => {
  const bodies = ['if (n > 1) { s += n; s += "q" + n } return s', '{ s += n; s += "q" + n } return s', 's += n; s += "q" + n; return s', 'if (n > 1) { s = s + n; s += "q" + n } return s',
    'if (n > 1) { s += 2; s += "q" } return s', 'if (n > 1) { s += n; s = s + ("q" + n) } return s', 'if (n > 1) { s += "q" + n } return s', 'if (n > 1) { s += n; s += "" + n } return s',
    'for (let i = 0; i < n; i++) { s += i; s += "q" + i } return s', 'for (let i = 0; i < n; i++) { s += "q" + i } return s', 'while (n > 1) { s += n; s += "q" + n; n-- } return s',
    'if (n > 1) { s += n; s += `q${n}` } return s', 'if (n > 1) { s += 1; s += n + "q" + n; s += 5 } return s', 'if (n > 1) { s++; s += "q" + n } return s', 'if (n > 1) { s = 7; s += "q" + n } return s']
  const heads = ['0', "''", 'null', 'n', 'true', 'undefined', '[]']
  const forms = heads.flatMap(head => bodies.map(body => `let s = ${head}; ${body}`))
  agrees(forms.map((form, k) => `export let f${k} = (n) => { ${form} }`).join('\n'), over(forms.map((_, k) => `f${k}`), [0, 3, 2.5]))
})

// A module's binding is a build wherever a function appends to it. A callee that runs between an
// append's read of the binding and its write, and keeps the binding, appends to it or replaces
// it, leaves each value what the source says it is.
test('string build: a module binding, and the callees that read it mid-append', () => {
  const src = `
    let out = '', held = '', log = []
    const put = (x) => { out += x }
    const keep = () => { held = out; return '<kept>' }
    const more = () => { out += '<inner>'; return '<more>' }
    const swap = () => { out = 'swapped '; return '<swap>' }
    const both = () => { log.push(out); out += '<b>'; return out.length }
    export let built = (n) => { out = ''; for (let i = 0; i < n; i++) put('ab' + i); return out }
    export let measured = (n) => { out = 'len:'; for (let i = 0; i < n; i++) put('xy'); return out.length }
    export let keptBy = (n) => { out = 'a module string '; held = ''; for (let i = 0; i < n; i++) out += keep(); out += '.'; return held + '|' + out }
    export let appendedBy = (n) => { out = 'the callee appends '; for (let i = 0; i < n; i++) out += more(); return out }
    export let replacedBy = (n) => { out = 'the callee replaces '; for (let i = 0; i < n; i++) out += swap(); return out }
    export let loggedBy = (n) => { out = 'logged '; log = []; for (let i = 0; i < n; i++) out += both(); return log.join('|') + '|' + out }
    export let copiedOut = (n) => { out = 'copied out '; let t = ''; for (let i = 0; i < n; i++) { put('c'); if (i === 2) t = out } put('!'); return t + '|' + out }
    export let valued = (n) => { out = 'value of the append '; let t = ''; for (let i = 0; i < n; i++) t = (out += 'v'); out += '#'; return t + '|' + out }
    export let inline = (n) => { out = 'inline '; held = ''; for (let i = 0; i < n; i++) out += (held = out, 'z'); out += '.'; return held + '|' + out }
    export let across = (n) => { for (let i = 0; i < n; i++) put('+'); return out }
  `
  agrees(src, [...over(['built', 'measured', 'keptBy', 'appendedBy', 'replacedBy', 'loggedBy', 'copiedOut', 'valued', 'inline'], [0, 1, 2, 5, 9, 40]),
    ['across', 3], ['across', 0], ['across', 30], ['built', 3], ['across', 2]])
})

// A build an earlier call left ends the heap as the next call starts. Grown where it lies, its
// pointer would stay one made before the call, and the call would give the heap back through the
// units it added: a build grows in place only where the running call made it (`__sb_room`).
test('string build: a module binding appended call after call, among calls that free what they made', () => {
  const src = `
    let text = ''
    export const add = (k) => { for (let i = 0; i < 20; i++) text += 'w' + (i + k); if (text.length > 3000) text = ''; return text.length }
    export const hash = (k) => { let h = 0; for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0; return h }
    export const churn = (k) => { const t = []; for (let i = 0; i < 40; i++) t.push({ i, s: 'c' + i }); return t.length + t[k % 40].s.length }
  `
  const calls = []
  for (let k = 0; k < 60; k++) calls.push(['add', k], ['add', k + 7], ...(k % 3 ? [['churn', k]] : []), ['hash', k])
  agrees(src, calls)
})

// A loop that gives each round's memory back (emit/control-flow.js iterationRelease) around a
// build made before it. Where the append comes first in a round, the buffer ends the heap the
// release left and grows where it lies, below the round's mark: the walk from the log keeps it
// to its end (module/core/reach.js `__reach_in`).
test('string build: a build older than a loop that frees its rounds', () => {
  const src = `
    let log = ''
    const note = (x) => { log += x }
    const work = (k) => { const t = []; for (let i = 0; i < 40; i++) t.push({ i, s: 'c' + i }); return t.length + t[k % 40].s.length }
    const hashOf = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h }
    export let called = (n) => { log = 'a string long enough to be a buffer '; let h = 0; for (let i = 0; i < n; i++) { note('n' + (i % 10)); h += work(i) } return h + log.length + hashOf(log) }
    export let local = (n) => { let s = 'a string long enough to be a buffer '; s += '!'; let h = 0; for (let i = 0; i < n; i++) { s += i % 10; h += work(i) } return h + s.length + hashOf(s) }
    export let first = (n) => { log = 'a string long enough to be a buffer '; log += '!'; let h = 0
      for (let i = 0; i < n; i++) { log += 'unit; '; const big = 'abcdefgh'.repeat(6000 + i); h += big.length + big.charCodeAt(i % 4000) }
      return h + log.length + hashOf(log) }
    export let filled = (n) => { log = 'a string long enough to be a buffer '; log += '!'; let h = 0
      for (let i = 0; i < n; i++) { log += i % 10; const t = new Array(10000).fill(i); h += t.length + t[i % 100] }
      return h + log.length + hashOf(log) }
  `
  agrees(src, [...over(['called', 'local'], [0, 5, 400, 3000]), ...over(['first', 'filled'], [0, 1, 2, 3, 150])])
})

// What is appended: strings short and long, single units, numbers, booleans, a missing value, and
// units no packed string holds. The build passes from a packed string to a buffer and stays one.
test('string build: every kind of operand, across the packed length', () => {
  const src = `
    export let units = (text, n) => { let s = ''; for (let i = 0; i < n; i++) s += text[i % text.length]; return s }
    export let numbers = (n) => { let s = ''; for (let i = 0; i < n; i++) s += i * 1000.5; return s }
    export let mixed = (n) => { let s = ''; for (let i = 0; i < n; i++) s += i + ',' + (i % 2 === 0) + ';' + (i % 3 ? null : undefined); return s }
    export let wide = (n) => { let s = ''; for (let i = 0; i < n; i++) s += i % 2 ? 'é' : 'a'; return s }
    export let empty = (n) => { let s = ''; for (let i = 0; i < n; i++) s += ''; return s + '|' + s.length }
    export let sum = (n) => { let s = 'n:'; for (let i = 0; i < n; i++) s = s + i + '/' + n; return s }
    export let two = (n) => { let a = '', b = 'b:'; for (let i = 0; i < n; i++) { a += i; b += a.length + '.' } return a + '|' + b }
    export let read = (n) => { let s = ''; for (let i = 0; i < n; i++) s += 'k' + i; let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h + s.indexOf('k7') + s.length }
  `
  agrees(src, [...[0, 1, 5, 6, 7, 8, 30].flatMap(n => [['units', 'abc', n], ['units', 'héllo wörld', n]]),
    ...over(['numbers', 'mixed', 'wide', 'empty', 'sum', 'two', 'read'], [0, 1, 2, 6, 7, 33, 300])])
})

// The shapes a build takes: each appends through the binding, and reads it in its loop with no seal.
const SHAPES = `
  let lines = []
  export let returned = (n) => { let s = ''; for (let i = 0; i < n; i++) s += 'ab'; return s.length }
  export let readAfter = (n) => { let s = ''; for (let i = 0; i < n; i++) s += 'ab'; return s.charCodeAt(n) + s.length }
  export let number = (n) => { let s = ''; for (let i = 0; i < n; i++) s += i * 1000.5; return s.length }
  export let template = (n) => { let s = ''; for (let i = 0; i < n; i++) s += \`\${i}:\${n};\`; return s.length }
  export let twoBuilders = (n) => { let a = '', b = ''; for (let i = 0; i < n; i++) { a += 'ab'; b += 'cd' } return a.length + b.length }
  export let pushedAfter = (n) => { let s = ''; for (let i = 0; i < n; i++) s += 'ab'; lines.push(s); return s.length }
  export let padded = (n) => { let s = 'x'; while (s.length < n) s += ' '; return s.length }
  let text = ''
  const emit = (x) => { text += x }
  export let moduleBound = (n) => { text = ''; for (let i = 0; i < n; i++) emit('ab'); return text.length }
`
/** The text of the first loop of `text`. */
const loopOf = (text) => {
  const at = text.indexOf('(loop')
  let depth = 0, end = at
  do { if (text[end] === '(') depth++; else if (text[end] === ')') depth--; end++ } while (depth)
  return text.slice(at, end)
}
test('string build: the append is the build\'s, and the loop seals nothing', () => {
  const text = wat(SHAPES, { optimize: 2 })
  for (const name of ['returned', 'readAfter', 'number', 'template', 'twoBuilders', 'pushedAfter', 'padded']) {
    const loop = loopOf(funcWat(text, name))
    ok(/\$__sb_append/.test(loop), `${name}: the loop appends to the build`)
    ok(!/\$__sb_seal/.test(loop), `${name}: no seal in the loop`)
  }
})

// The work of a build is its length's, whatever is allocated between its appends: four times
// the appends take a small multiple of four times the time (a copy of the whole string at each
// append takes sixteen). The least of several runs at each size, so a busy machine moves neither.
test('string build: four times the appends, not sixteen times the work', () => {
  const m = jz(SHAPES, { optimize: 'speed' }).exports
  const least = (f, n) => { let t = Infinity; for (let r = 0; r < 7; r++) { const t0 = performance.now(); f(n); t = Math.min(t, performance.now() - t0) } return t }
  for (const name of ['readAfter', 'number', 'template', 'twoBuilders', 'pushedAfter', 'moduleBound']) {
    m[name](2000)
    const small = least(m[name], 20000), large = least(m[name], 80000)
    ok(large < small * 10, `${name}: ${small.toFixed(2)} ms at 20,000 appends, ${large.toFixed(2)} ms at 80,000`)
  }
})

// A long build among short-lived strings: the loop's compaction (optimize/loop-compact.js) moves
// the buffer with its capacity and the room past its length.
test('string build: a build outlives the compaction of its loop', () => {
  const src = `
    export let long = (n) => {
      let s = '', t = '', h = 0
      for (let i = 0; i < n; i++) { s += i % 10; t += 'row ' + i + ';'; if (i % 1000 === 999) { h = (h * 31 + t.length) | 0; t = '' } }
      for (let i = 0; i < s.length; i += 97) h = (h * 31 + s.charCodeAt(i)) | 0
      return h + s.length
    }
  `
  agrees(src, [['long', 10], ['long', 5000], ['long', 400000]])
})

// The runtime's own walks put a string together the same way: what a `replace` makes of a text of n units takes a
// multiple of n, however many matches there are and whatever is allocated at each (22.1.3.19, 22.1.3.20, 22.2.6.11).
const REPLACED = `
  const text = (n) => { let s = ''; for (let i = 0; i < n; i++) s += 'abcdefgh,'; return s }
  export let called = (n) => text(n).replace(/a(b)/g, (m, b) => b + m).length
  export let numbers = (n) => text(n).replace(/a/g, (m, at) => at * 1.5).length
  export let swapped = (n) => text(n).replace(/,/g, ';').length
  export let patterns = (n) => text(n).replace(/(a)(b)/g, '$2$1$&').length
  export let made = (n, p) => text(n).replace(new RegExp(p, 'g'), (m) => m + m).length
  export let madeText = (n, p) => text(n).replace(new RegExp(p, 'g'), '[$&]').length
  export let all = (n) => text(n).replaceAll('abcdefgh', (m) => m + '-' + m).length
  export let allText = (n) => text(n).replaceAll(',', 'a text longer than a word').length
  export let allPatterns = (n) => text(n).replaceAll(',', '$&$&').length
  export let codes = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(65 + i % 26); return String.fromCharCode(...a).length }
`
test('string build: a replacement takes a multiple of its text', () => {
  for (const name of ['called', 'numbers', 'swapped', 'patterns', 'made', 'madeText', 'all', 'allText', 'allPatterns', 'codes']) for (const optimize of levels(...SWEEP)) {
    const { exports, memory } = jz(REPLACED, { optimize }), n = 20000
    const want = oracle(REPLACED)[name](n, 'c'), got = exports[name](n, 'c')
    is(got, want, `O${optimize} ${name}: the host's length`)
    // (two bytes a unit; a text copied at each of its matches takes gigabytes)
    ok(memory.buffer.byteLength < 24 * 2 * (want + 9 * n), `O${optimize} ${name}: ${memory.buffer.byteLength >> 10} KB for ${want} units`)
  }
})
test('string build: a replacement over odd texts and patterns', () => {
  const texts = ["''", "'a'", "'abcab'", "'aaaa'", "'a longer text, a second one'", "'é à ü a'", "'a\\u{1F600}b\\u{1F600}'", "('xy' + n).repeat(5)"]
  const replacements = ["(m) => m + m", "(m, at) => at", "() => ''", "() => undefined", "(m) => { k++; return m + k }", "() => 'a text of its own that is long'",
    "'-'", "''", "'$&$&'", "\"[$`|$']\"", "'$$'", "'$1'", "'a longer replacement, by far'", "String(n)", "'<$<w>>'"]
  const ways = [...["'a'", "''", "'ab'", "'zz'"].flatMap(q => [r => `.replace(${q}, ${r})`, r => `.replaceAll(${q}, ${r})`]),
    ...['/a/g', '/a/', '/(a)(b)?/g', '/(?:)/g', '/(?:)/gu', '/a/y', '/(?<w>[a-z])/g', '/$/g'].map(p => r => `.replace(${p}, ${r})`)]
  const codes = ["String.fromCharCode(97, n + 98)", "String.fromCharCode(97, 98, 99, 100, 101, 102, 103, 104 + n)", "String.fromCharCode(0x20AC, n)", "String.fromCharCode(...[1, 2, 3].map(x => x + 64 + n))",
    "String.fromCodePoint(0x1F600, 97 + n)", "String.fromCodePoint(...[0x1F600, 98, 99, 100, 101])", "String.fromCharCode(65600 + n, n - 1)"]
  const forms = [...codes, ...ways.flatMap(way => texts.flatMap(t => replacements.map(r => t + way(r))))]
  // (what a module holds in all: a source of every form is one the solve takes long over)
  const size = 80, sources = Array.from({ length: Math.ceil(forms.length / size) }, (_, i) => forms.slice(i * size, (i + 1) * size))
  sources.forEach((part, i) => {
    const src = 'let k = 0\n' + part.map((f, j) => `export let f${j} = (n) => ${f}`).join('\n')
    const all = (m) => part.map((_, j) => [m[`f${j}`](0), m[`f${j}`](3)])
    const want = all(oracle(src)), optimize = levels(...SWEEP)[i % levels(...SWEEP).length], got = all(jz(src, { optimize }).exports)
    is(part.filter((_, j) => got[j][0] !== want[j][0] || got[j][1] !== want[j][1]), [], `O${optimize}, forms ${i * size} on`)
  })
})
