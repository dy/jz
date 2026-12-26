// The matcher and the string methods that take a pattern, held to the engine that runs the test (ECMA-262 22.2.2, 22.1.3):
// the patterns real programs use, patterns made at random, and what each method hands on.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { jz, compile, oracle } from './util.js'
import { parseRegex, compileRegex } from '../module/regex.js'
import { casesOf } from '../module/regex/case.js'

// Every way a program asks a pattern, of one text, as one string: undefined and null keep apart from their names.
const PROBE = `
const shown = (m) => m === null ? null : [m.index, ...Array.from(m, x => x === undefined ? 'U' : 's' + x)]
const parts = (list) => list.map(x => x === undefined ? 'U' : 's' + x)
`
const probe = (i, p, f) => `export let r${i} = (s) => { const re = /${p}/${f}, o = []
  o.push(re.test(s), re.lastIndex); re.lastIndex = 0
  o.push(shown(re.exec(s)), re.lastIndex); re.lastIndex = 0
  o.push(s.search(re), s.replace(re, '<$&$1>'), s.replace(re, (...a) => '<' + parts(a.map(x => typeof x === 'object' ? JSON.stringify(x) : x)).join('~') + '>'), parts(s.split(re)), parts(s.split(re, 3))${
    f.includes('g') ? `, s.match(re), [...s.matchAll(re)].map(shown), s.replaceAll(re, '[$\`]')` : ''})
  return JSON.stringify(o) }`
// The matcher alone, and the walks that step past an empty match.
const brief = (i, p, f) => `export let r${i} = (s) => { const re = /${p}/${f}; return JSON.stringify([shown(re.exec(s)), re.lastIndex, s.replace(re, '<$&$1>'), parts(s.split(re))]) }`
/** Hold `patterns` ([pattern, flags, texts]) to the host, all in one program. */
const agree = (patterns, asked = probe) => {
  const src = PROBE + patterns.map(([p, f], i) => asked(i, p, f)).join('\n')
  const want = oracle(src), got = jz(src).exports
  const off = []
  patterns.forEach(([p, f, texts], i) => { for (const t of texts) { const w = want['r' + i](t), g = got['r' + i](t); if (w !== g) { off.push(`/${p}/${f} on ${JSON.stringify(t)}\n  host ${w}\n  jz   ${g}`); break } } })
  is(off.join('\n'), '')
}

const REAL = [
  ['^(?:[a-z0-9!#$%&\'*+/=?^_`{|}~-]+(?:\\.[a-z0-9!#$%&\'*+/=?^_`{|}~-]+)*)@(?:(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$'.replace(/\//g, '\\/'), 'i', ['a.b@c.de', 'a..b@c.de', 'x@y', 'foo+bar@ex-ample.co.uk', 'x@-a.com']],
  ['^(\\d{4})-(\\d{2})-(\\d{2})(?:T(\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.(\\d+))?)?(Z|[+-]\\d{2}:?\\d{2})?)?$', '', ['2026-12-26', '2026-12-26T10:20Z', '2026-12-26T10:20:30.123+05:00', '2026-1-1']],
  ['"(?:[^"\\\\]|\\\\.)*"', 'g', ['a "b" c', '"a\\"b" x "', '"abc\\"', '""']],
  ['^(?=.*\\d)(?=.*[a-z])(?=.*[A-Z]).{8,}$', '', ['Passw0rd', 'password', 'PASSW0RDa', 'Pw0']],
  ['\\B(?=(\\d{3})+(?!\\d))', 'g', ['1234567', '12', '123456.789', 'a1000']],
  ['^\\s+|\\s+$', 'g', ['  a b  ', '', '\n\t', 'a']],
  ['<(\\w+)(?:\\s+[^>]*)?>(.*?)<\\/\\1>', 'gs', ['<b>x</b><i a="1">y</i>', '<b>x</i>', '<a><b>q</b></a>']],
  ['([^=&?]+)=([^&]*)', 'g', ['?a=1&b=2&c', 'x==y', '']],
  ['^(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)(?:\\.(?!$)|$)){4}$', '', ['192.168.1.1', '256.1.1.1', '1.2.3', '1.2.3.4.']],
  ['((?:[^\\/]*\\/)*)(.*)', '', ['/a/b/c.txt', 'x', 'a/']],
  ['(?<!\\$)\\b(\\d+)(?:px|em|%)', 'g', ['$10px 20px 5em 7', '3%', 'a4px']],
  ['^(a+)+$', '', ['aaaaaaaaaaaab', 'aaaa']],
  ['(a*)*b|c', '', ['aaaa', 'aab', 'xc']],
  ['^(?:(\\d+)|(\\w+))(?:,(?:(\\d+)|(\\w+)))*$', '', ['1,a,2', 'a,1,b', '1,,2']],
  ['\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*|(["\'])(?:\\\\.|(?!\\1).)*\\1', 'g', ['a /* b */ c // d\n"e//f" \'x\\\'y\'', '/* open', '"un']],
  ['(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$', '', ['YWJj', 'YWI=', 'YQ==', 'Y']],
  ['((\\w)(\\w)?)+', '', ['abc', 'a b', '']],
  ['(z)((a+)?(b+)?(c))*', '', ['zaacbbbcac', 'zc', 'z']],
  ['^(?:x{2,3}){2,}$', '', ['xxxx', 'xxxxx', 'xxxxxxx', 'xxx']],
  ['(?:a|ab)(?:c|bcd)(d*)$', '', ['abcd', 'acd', 'abcdd']],
  ['(\\s*)(--?[\\w-]+)(?:=("[^"]*"|\\S+))?', 'g', ['  --foo="a b" -x=1 --y', '-', '--a=']],
  ['(?<=(a|ab)(c?))d', '', ['abcd', 'acd', 'abd', 'cd']],
  ['(?<year>\\d{4})-(?<month>\\d\\d)', 'g', ['2026-12 2027-01', '99-1']],
]
test('regex match: patterns of real programs answer as the host', () => agree(REAL))

// The forms a class, an escape and a brace take where no `u` flag holds them to the letter (Annex B 1.4).
test('regex match: classes, escapes and lone braces answer as the host', () => {
  const texts = ['', 'a', 'aA', 'z', '-', '_', '.', '{', '{{x}}', '}', ']', '5', '\n', '\f\v\b', 'B', 'é É È', 'ς Σ σ', '[z-a]', '{5,3}', 'x{,3}', '\u0002', '^', 'k ſ', '\n2']
  agree([['{', ''], ['{{(\\w+)}}', ''], ['a{', ''], ['[z-]', ''], ['[a-z-_]', ''], ['[\\w-.]', ''], [']', ''], ['\\{5,3}', ''], ['x{,3}', ''], ['[\\--a]', ''], ['[a-\\d]', ''], ['(?:|a)', 'g'], ['[^]', ''], ['[]', ''],
    ['a|b*', ''], ['(?=a)*', ''], ['(?<=(a)+)A', ''], ['[^\\S\\n]', ''], ['(a)\\1', 'i'], ['[\\b]', ''], ['\\cB', ''], ['é', 'gi'], ['[à-ü]', 'gi'], ['[_-b]', 'i'], ['\\12', ''], ['(a)\\2', ''], ['σ', 'gi'], ['[\\D]', 'g'], ['[\\W_]', 'g'], ['#(?:a)?', ''],
    ['K', 'i'], ['[^k]', 'gi'], ['.', 'gu'], ['[^a]', 'gu'], ['\\u{61}', 'u'], ['[A-Z]', 'gu'],
    ['k', 'giu'], ['s', 'giu'], ['[j-l]', 'giu'], ['\\w', 'giu'], ['\\W', 'giu'], ['\\b.', 'giu'], ['[^\\w]+', 'giu'], ['ß', 'giu'], ['ß', 'gi'], ['ς', 'giu'],
  ].map(([p, f]) => [p, f, texts]), brief)
})

// The letters past ASCII come from a table of the compiler's own (module/regex/case.js). Held to the host's, of which an
// older Unicode may leave a letter unpaired: it is asked of those it pairs, and of all where it is as new.
test('regex match: the letters of two cases are the host\'s', () => {
  const latest = +process.versions.unicode >= 17, off = []
  const upper = (c) => { const up = String.fromCharCode(c).toUpperCase(); return up.length !== 1 || c > 127 && up.charCodeAt(0) < 128 ? c : up.charCodeAt(0) }
  const alike = new Map()
  for (let c = 0; c < 65536; c++) { const k = upper(c); alike.has(k) ? alike.get(k).push(c) : alike.set(k, [c]) }
  const listed = (ranges) => ranges.flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i))
  for (let c = 0; c < 65536; c++) {
    const want = alike.get(upper(c))
    if ((latest || want.length > 1) && listed(casesOf(c, c, false)).join() !== want.join()) off.push(c)
  }
  is(off.join(), '')
  // folding, by the host's own matcher over every letter that has a case
  const letters = Array.from({ length: 0x1F000 }, (_, c) => c).filter(c => (c < 0xD800 || c > 0xDFFF) && /\p{Changes_When_Casemapped}/u.test(String.fromCodePoint(c)))
  const all = letters.map(c => String.fromCodePoint(c)).join('')
  for (let i = 0; i < letters.length; i += 3) {
    const c = letters[i], want = [...all.matchAll(new RegExp(`\\u{${c.toString(16)}}`, 'giu'))].map(m => m[0].codePointAt(0))
    if ((latest || want.length > 1) && listed(casesOf(c, c, true)).join() !== want.join()) off.push(c)
  }
  is(off.join(), '')
  // a range is what its letters are
  for (const [lo, hi] of [[0x61, 0x7A], [0xC0, 0xDF], [0x370, 0x3FF], [0x400, 0x42F], [0x1F00, 0x1FFF], [0x80, 0xFFFF]]) for (const unicode of [false, true])
    is(listed(casesOf(lo, hi, unicode)).join() === [...new Set(Array.from({ length: hi - lo + 1 }, (_, i) => listed(casesOf(lo + i, lo + i, unicode))).flat())].sort((a, b) => a - b).join(), true)
})

// A seeded grammar of patterns: what the host takes jz takes, what it refuses jz refuses, and both answer alike.
const SEED = 0x51ed
const grammar = (seed) => {
  const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
  const int = k => Math.floor(r() * k), pick = a => a[int(a.length)]
  const LIT = ['a', 'b', 'c', 'A', 'B', '1', '2', '_', '-', ' ', '\\.', '\\-', '\\/', '\\[', '\\(', '\\{', '\\\\', '\\n', '\\f', '\\0', '\\x61', '\\u0062', '\\cJ', 'é', ']', '}', '{', ',', '=', '\\$', '\\*', '\\|']
  const IN_CLASS = ['a', 'b', 'z', 'A', 'Z', '0', '_', '-', '.', ' ', '*', '(', '{', '[', '\\]', '\\\\', '\\-', '\\^', '\\d', '\\D', '\\w', '\\W', '\\s', '\\S', '\\b', '\\n', '\\x61', 'é', '^', '$', '|']
  let groups = 0
  const cls = () => { let s = '[' + (r() < .3 ? '^' : ''); for (let n = int(5); n > 0; n--) s += r() < .35 ? pick(['a-z', 'A-Z', '0-9', 'b-B', 'A-z', '!-/', '\\x61-\\x63', 'a-\\d', '\\w-.', 'z-_', '_-b']) : pick(IN_CLASS); return s + ']' }
  const atom = d => { const k = r(); if (k < .45 || d > 2) return pick(LIT); if (k < .68) return cls(); if (k < .78) return pick(['.', '\\d', '\\w', '\\s', '\\D', '\\W']); if (k < .82) return pick(['^', '$', '\\b', '\\B']); if (k < .86 && groups) return '\\' + (1 + int(groups)); if (k < .94) { groups++; return `(${alt(d + 1)})` } return pick(['(?:', '(?=', '(?!', '(?<=', '(?<!']) + alt(d + 1) + ')' }
  const seq = d => { let s = ''; for (let n = 1 + int(3); n > 0; n--) { s += atom(d); if (r() < .35) s += pick(['*', '+', '?', '{2}', '{1,2}', '{0,1}', '{1,}', '*?', '+?', '??', '{,2}', '{2,1}']) } return s }
  const alt = d => { let s = seq(d); while (r() < .25) s += '|' + (r() < .1 ? '' : seq(d)); return s }
  return {
    pattern: () => { groups = 0; return [alt(0).replace(/^\//, 'a'), pick(['', '', 'g', 'i', 'gi', 'm', 's', 'y', 'u', 'gu'])] },
    text: () => { let s = ''; for (let n = int(9); n > 0; n--) s += pick(['a', 'b', 'c', 'z', 'A', 'B', '1', '2', '0', '_', '-', ' ', '.', '/', '\n', '\f', '\b', 'é', 'É', '{', '}', '[', ']', '\\', ',', '^', '$', '\0', 'ab', 'aa']); return s },
  }
}
test('regex match: random patterns are taken and answer as the host', () => {
  const g = grammar(SEED), taken = [], refused = []
  for (let i = 0; i < 160; i++) {
    const [p, f] = g.pattern()
    let host = true
    try { new RegExp(p, f) } catch { host = false }
    if (host) taken.push([p, f, Array.from({ length: 10 }, g.text)]); else refused.push([p, f])
  }
  for (let i = 0; i < taken.length; i += 30) agree(taken.slice(i, i + 30), brief)
  is(refused.filter(([p, f]) => { try { jz(`export let f = (s) => /${p}/${f}.test(s)`); return true } catch { return false } }).map(([p, f]) => `/${p}/${f}`).join(' '), '', 'a pattern the host refuses')
})

// A pattern whose rounds each match in one way keeps no list of choices; one that can go back does, on the free memory
// past the heap, so its depth is the text's, not the wasm stack's.
test('regex match: a choice is kept only where a match can go back to one', () => {
  const form = (p, f = '') => { const c = compileRegex(parseRegex(p, f)); return c.includes('$sp') ? 'choices' : c.includes('$gbt_') ? 'gives back' : 'one way' }
  for (const p of ['a+$', '(?:ab)+$', '^(?:a|b)*c$', '"(?:[^"\\\\]|\\\\.)*"', '^[^@]+@[^@]+$', '(\\w+)\\s(\\w+)', '\\s+x', '(?<=a+)b', '.*?x']) is(form(p), 'one way', p)
  for (const p of ['a+ab', '.*x']) is(form(p), 'gives back', p)
  for (const p of ['a+(?=a)', '(?:ab|a)+$', '(a*)*b', '(?:\\d+,)*\\d+$']) is(form(p), 'choices', p)
})

const DEEP = `export let f = (n) => {
  const s = 'ab'.repeat(n) + 'c', m = /^(?:(a)|(b))*c$/.exec(s), k = /^(?:(a)|(ab)|(b))*c$/.exec(s)
  return [m[0].length, m[1] === undefined, m[2], k[0].length, k[2], /^(?:x|xx)*z/.test('xxxxxxxxxxxxxxxxxxx'), /(a|ab)(c|bcd)(d*)$/.exec('xabcd').join('~'), 'a1b22'.split(/(\\d)+/).join('_')].join() }`
test('regex match: a match is as deep as its text, in every memory', () => {
  const want = '100001,true,b,100001,,false,abcd~a~bcd~,a_1_b_2_'
  is(oracle(DEEP).f(50000), want)
  is(jz(DEEP).exports.f(50000), want)
  is(jz(DEEP, { memory: new WebAssembly.Memory({ initial: 16 }), importMemory: true }).exports.f(50000), want, 'imported memory')
  is(jz(DEEP, { memory: new WebAssembly.Memory({ initial: 16, maximum: 1024, shared: true }), sharedMemory: true }).exports.f(50000), want, 'shared memory')
})

test('regex match: split hands on captures and stops at its limit', () => {
  const src = `export let f = (s) => [s.split(/(,)|(;)/), s.split(/(,)|(;)/, 4), s.split(/,/, 0), s.split(/,/, 2), s.split(/(?:)/, 3), s.split(/(b)?/), s.split(/,/, -1), s.split(/(,)/, undefined), s.split(/(,)/, 1.9)]
    .map(l => l.length + ':' + l.map(x => x === undefined ? 'U' : x).join('|')).join(' ')`
  const { f } = jz(src).exports, want = oracle(src).f
  for (const s of ['', 'a,b;c', 'abc', ',', 'a;;b,']) is(f(s), want(s), s)
})

// What `replace` puts in a match's place: a function by any name it is reached by, called with every argument the
// specification hands it (22.1.3.19, 22.2.6.11), and any other value as its text.
test('replace: a function is called wherever it came from, and handed all of its arguments', () => {
  const src = `
    function named(c) { return '<' + c + '>' }
    const bound = (c, at) => c + at
    function counted() { return arguments.length + ':' + arguments[arguments.length - 1] }
    const rest = (...a) => a.length + ':' + a.map(x => x === undefined ? 'U' : x).join('|')
    const held = { f: m => m + '!', g: 'q' }
    const by = (t, f) => t.replace(/b/g, f) + t.replace('b', f) + t.replaceAll('b', f) + t.replaceAll(/b/g, f)
    const WIDE = /(a)(b)?(c)?(d)?(e)?(f)?(g)?(h)?(i)?/g
    export let names = (s) => s.replace(/b/g, named) + s.replace('b', named) + s.replaceAll('b', named) + s.replaceAll(/b/g, bound)
    export let whole = (s) => s.replace(/(a)(b)?(c)?/g, rest) + s.replace(WIDE, rest) + s.replace(WIDE, counted) + s.replace(WIDE, (m, ...a) => a.length) + s.replace('b', rest) + s.replaceAll('b', rest)
    export let either = (s) => by(s, 'x') + by(s, m => m + m) + by(s, 5) + by(s, null) + by(s, held[s.length > 2 ? 'f' : 'g'])
    export let empty = (s) => s.replaceAll('', m => '-') + s.replaceAll('', (m, at) => at) + s.replace('', () => '^') + s.replaceAll('zz', () => '!')`
  const got = jz(src).exports, want = oracle(src)
  for (const name of ['names', 'whole', 'either', 'empty']) for (const s of ['abcxabb', 'b', '', 'zzz']) is(got[name](s), want[name](s), name + ' ' + s)
})
test('replace: a value that is no function is put in as its text', () => {
  const values = ['5', '1.5', 'null', 'undefined', 'true', '[1, 2]', '10n', '({ toString() { return "o" } })', '"$&$&"', '"$$"', '`$1`']
  const src = values.map((v, i) => `export let v${i} = (s) => { const r = s.length > 2 ? ${v} : 'z'; return s.replace(/(b)/g, ${v}) + s.replace(/b/, ${v}) + s.replace('b', ${v}) + s.replaceAll('b', ${v}) + s.replaceAll(/(b)/g, r) }`).join('\n') + `
    export let none = (s) => s.replace(/b/g) + s.replace('b') + s.replace() + s.replaceAll('b')`
  const got = jz(src).exports, want = oracle(src)
  for (const name of [...values.keys()].map(i => 'v' + i).concat('none')) is(got[name]('abcxabb'), want[name]('abcxabb'), name)
  throws(() => jz(`export let f = (s) => s.replaceAll(/b/, 'x')`), /replaceAll requires the \/g flag/)
})

// A pattern no one literal is known for: which of the program's it is, the run tells.
/** The same as `agree`, every pattern reached through a table of them all. */
const agreeHeld = (patterns, optimize) => {
  const src = PROBE + `const T = [${patterns.map(([p, f]) => `/${p}/${f}`).join(', ')}]
export let f = (s, k, at) => { const re = T[k], o = [], groups = (m) => [shown(m), m && m.groups ? JSON.stringify(m.groups) : '']
  const from = (v) => { o.push(v, re.lastIndex); re.lastIndex = at }
  re.lastIndex = at
  from(re.test(s)); from(groups(re.exec(s))); from(s.search(re)); from(s.replace(re, '<$&$1$<year>>')); from(parts(s.split(re))); from(parts(s.split(re, 3)))
  from(s.replace(re, (...a) => '<' + parts(a.map(x => typeof x === 'object' ? JSON.stringify(x) : x)).join('~') + '>'))
  from(re.global ? s.match(re) : groups(s.match(re)))
  if (re.global) { from([...s.matchAll(re)].map(groups)); from(s.replaceAll(re, '[$\`]')) }
  return JSON.stringify([o, re.source, re.flags, String(re)]) }`
  const want = oracle(src).f, got = jz(src, optimize && { optimize }).exports.f, off = []
  patterns.forEach(([p, f, texts], k) => { for (const [i, t] of texts.entries()) { const w = want(t, k, i % 3), g = got(t, k, i % 3); if (w !== g) { off.push(`/${p}/${f} on ${JSON.stringify(t)}\n  host ${w}\n  jz   ${g}`); break } } })
  is(off.join('\n'), '')
}
test('held patterns: every method over a pattern of a table answers as the host', () => {
  agreeHeld(REAL)
  const g = grammar(SEED + 1), taken = []
  while (taken.length < 40) { const [p, f] = g.pattern(); try { new RegExp(p, f) } catch { continue } taken.push([p, f, Array.from({ length: 6 }, g.text)]) }
  agreeHeld(taken.slice(0, 20), 'size')
  agreeHeld(taken.slice(20))
})
test('held patterns: in the shapes programs hold them', () => {
  const src = `
    const RULES = { num: /\\d+/y, id: /[a-z_]\\w*/y, ws: /\\s+/y, op: /[-+*/()=]/y }
    export let lexer = (s) => { const out = []; let i = 0
      while (i < s.length) { let hit = false; for (const k in RULES) { const re = RULES[k]; re.lastIndex = i; const m = re.exec(s); if (m) { if (k !== 'ws') out.push(k + ':' + m[0]); i = re.lastIndex; hit = true; break } } if (!hit) out.push('?' + s[i++]) }
      return out.join(' ') }
    const up = (m) => m.toUpperCase() + '.', PAIRS = [[/a/g, 'z'], [/b/g, up], ['c', up], [/(x)(y)?/, '$1$1'], ['1', 1]]
    export let pairs = (s) => { for (const [re, to] of PAIRS) s = s.replace(re, to); return s }
    export let split = (s) => [s.split(s.length > 3 ? /[ ,]/ : ','), s.split(s.length > 3 ? ',' : /b/), s.split([/[ab]/, 'b'][s.length & 1], 2)].map(x => x.join('|')).join('#')
    const f = (t, re = /a/g, to = '-') => t.replace(re, to)
    export let params = (s) => f(s) + f(s, 'b') + f(s, /c/, 'C') + f(s, undefined, (m) => m + m)
    class Lex { constructor(t) { this.t = t; this.re = null } use(re) { this.re = re; return this } next() { const m = this.re.exec(this.t); return m ? m[0] : null } }
    export let field = (s) => { const l = new Lex(s); return [l.use(/a./g).next(), l.next(), l.use(/b/).next(), l.next()].join() }
    export let own = (s) => [/a/, { test: (x) => x.length > 3 }, { test(x) { return this.n === x.length }, n: 2 }].map(t => t.test(s)).join()
    export let nested = (s) => { const T = [/(a)(b)?/g, /(\\w)(\\w)/g]; return s.replace(T[0], (m, a, b, i) => '<' + m.replace(T[1], (x, y, z) => z + y) + a + b + i + '>') }
    const m = new Map([['g', /b/g], ['', /b/]])
    export let global = (s) => ['g', ''].map(k => { try { return s.replaceAll(m.get(k), '.') + [...s.matchAll(m.get(k))].length } catch (e) { return e.name } }).join()
    export let maybe = (s) => { const o = s.length > 3 ? { re: /a/ } : {}; try { return [o.re?.test(s), o.re.exec(s)?.index].join() } catch (e) { return e.name } }`
  for (const optimize of [undefined, 'size']) {
    const got = jz(src, optimize && { optimize }).exports, want = oracle(src)
    for (const name of Object.keys(want)) for (const s of ['', 'abc', 'bcab a, cc', 'aaab 12 = x1+ab?']) is(got[name](s), want[name](s), `${name} ${s}`)
  }
})
test('a pattern gives its source as the literal spells it', () => {
  const src = `export let f = () => [/[/]\\/a[\\]/]/.source, new RegExp('a/[/]b').source, String(/[^/]/g), new RegExp('').source, new RegExp('\\n').source].join(' ')`
  is(jz(src).exports.f(), oracle(src).f())
})
test('held patterns: a program that holds none carries nothing for them', () => {
  const held = (src) => /\$__rx_/.test(compile(src, { wat: true }))
  is(held(`export let f = (s) => s.replace(/a/g, 'b') + /b/.test(s) + s.split(/c/)`), false)
  is(held(`const T = ['a', 'b']; export let f = (s, k) => s.replace(T[k], 'b') + /b/.test(s)`), false)
  is(held(`const T = [/a/, 'b']; export let f = (s, k) => s.replace(T[k], 'b')`), true)
})

// ECMA-262 22.2.1.1 and Annex B 1.4: what a pattern may not hold, and what it may only without `u`.
test('regex match: a pattern the grammar refuses is a syntax error', () => {
  const takes = (p, f) => { try { jz(`export let f = (s) => /${p}/${f}.test(s)`); return true } catch { return false } }
  for (const [p, f] of [['[z-a]', ''], ['a{3,2}', ''], ['a**', ''], ['(?<n>a)(?<n>b)', ''], ['\\k<m>(?<n>a)', ''], ['{', 'u'], ['}', 'u'], [']', 'u'], ['a{', 'u'], ['\\-', 'u'], ['\\1', 'u'], ['[\\d-z]', 'u'], ['\\u{110000}', 'u'], ['(?=a)*', 'u'], ['\\c', 'u'], ['\\p', 'u'], ['[\\p]', 'u']]) {
    throws(() => new RegExp(p, f), `host refuses /${p}/${f}`)
    is(takes(p, f), false, `/${p}/${f}`)
  }
  for (const [p, f] of [['\\k', ''], ['\\-', ''], ['\\1', ''], ['(a)\\1', 'u'], ['[\\-]', 'u'], ['\\/', 'u'], ['(?<n>a)|\\k<n>', ''], ['\\u{1F600}+', 'u'], ['[\\u{61}-\\u{1F600}]', 'u']]) { ok(new RegExp(p, f)); is(takes(p, f), true, `/${p}/${f}`) }
})

test('regex match: a brace after a pattern, an else after an object', () => {
  const src = `export let f = (s) => { let r; if (/^#a/.test(s)) r = { x: 1 }; else { r = { x: /[/]/.test(s) ? 2 : 3 } } return r.x }`
  const { f } = jz(src).exports, want = oracle(src).f
  for (const s of ['#a', '/', '']) is(f(s), want(s), s)
})
