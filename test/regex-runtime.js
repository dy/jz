// `new RegExp(source, flags)` of a text the run gives (src/std/regexp.js, ECMA-262 22.2): the pattern is read and
// matched by the module itself, in place of the code a literal compiles to, and answers as the host's does.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { jz, oracle } from './util.js'

const said = (f, ...a) => { try { return JSON.stringify(f(...a)) } catch (e) { return `${e.name}: ${e.message}` } }

test('regex at run time: programs', () => {
  const at = levels(0, 2, 3)
  ;[
    `export let f = (s = 'a.b*c') => { const g = (b) => { if (b === '*') return /^.+$/; let A = b.replace(/[.+?^\${}()|[\\]\\\\]/g, '\\\\$&'); return new RegExp('^' + A.replace(/\\*/g, '[^.]+') + '$') }; return ['*', '*.x.org', 'x.org'].map(p => ['a.x.org', 'x.org', 'a.b.x.org'].map(h => g(p).test(h))) }`,
    `export let f = (s = 'b+') => { const r = new RegExp(s, 'g'), q = new RegExp(r), i = new RegExp(r, 'i'); return [r === q, q.source, q.flags, i.flags, String(i), r instanceof RegExp, typeof r, 'abbcb'.replace(r, m => m.length), 'abbcb'.replaceAll(r, '-'), [...'abbcb'.matchAll(r)].map(m => m.index), 'aBBc'.split(i), Object.keys(r).length, JSON.stringify({ r }), r.lastIndex] }`,
    `export let f = (s = 'b') => { const r = RegExp(s + '+'); return [r.test('abb'), r.exec('abb')[0], r.exec('abb').index, r.exec('abb').input] }`,
    `export let f = (s = '(?<y>\\\\d{4})-(?<m>\\\\d\\\\d)') => { const r = new RegExp(s), m = r.exec('on 2026-12-27'); return [m.groups.y, m.groups.m, m.length, '2026-12'.replace(r, '$<m>/$<y>'), '2026-12'.replace(r, (all, y, mm, at, str, g) => g.y + at + str)] }`,
    `const names = ['x', 'yy'], re = new RegExp('\\\\b(' + names.join('|') + ')\\\\b', 'g')
export let f = () => 'x + yy - xx'.replace(re, '<$1>')`,
    `const mk = (s) => new RegExp(s), table = [/a/, mk('b'), /c/i]
export let f = (s = 'B') => table.map(r => r.test('abc') + r.source + r.flags + r.ignoreCase)`,
    `export let f = (s = '[') => { try { new RegExp(s) } catch (e) { return [e instanceof SyntaxError, e.name, e.message] } }`,
    `export let f = (s = 'a') => { const r = new RegExp(s, 'y'); r.lastIndex = 2; return [r.test('bba'), r.lastIndex, r.test('bba'), r.lastIndex, structuredClone(r).source] }`,
    `export let f = (s = 'a') => [new RegExp(s), { r: new RegExp(s, 'gi') }].length`,
    `export let f = (a = '/', b = '\\n') => [new RegExp(a).source, new RegExp(b).source, new RegExp('[/]' + a).source, new RegExp('').source, String(new RegExp(b + a, 'm'))]`,
    `class T { constructor(s) { this.re = new RegExp(s, 'g') } find(t) { this.re.lastIndex = 0; let m, o = []; while ((m = this.re.exec(t)) !== null) o.push(m[0], m.index); return o } }
export let f = (s = '\\\\w+') => new T(s).find('ab cd, e')`,
  ].forEach((src, i) => is(said(jz(src, { optimize: at[i % at.length] }).exports.f), said(oracle(src).f), `at ${at[i % at.length]} of ${src}`))
})

// Random patterns, flags and texts, an Annex B form, a syntax error, a case fold among them. A text of surrogate pairs
// under `u` and `v` is left out: V8 finds an empty match within a pair, where 22.2.7.2 reads code points. So is one
// name given to groups of two alternatives, which jz refuses, in a literal too.
test('regex at run time: random patterns', () => {
  const src = 'export let f = ' + `(p, fl, s, k) => {
  try {
    const r = new RegExp(p, fl)
    if (k === 0) { const m = r.exec(s); return m === null ? null : [m.index, ...m, r.lastIndex] }
    if (k === 1) return [s.replace(r, '<$1$&>'), r.lastIndex]
    if (k === 2) return s.split(r)
    if (k === 3) return [r.test(s), r.lastIndex, r.test(s), r.lastIndex]
    if (k === 4) return [r.source, r.flags, r.global, r.unicode, String(r), s.search(r)]
    if (k === 5) return s.match(r)
    if (k === 6) { const o = []; if (fl.includes('g')) for (const m of s.matchAll(r)) o.push(m.index, m[0]); return o }
    if (k === 7) return s.replace(r, (m, ...a) => '[' + m + a.length + String(a[0]) + ']')
    return 0
  } catch (e) { return [e.name, e.message] }
}`
  let seed = 20261227
  const rnd = (n) => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) % n }, pick = (a) => a[rnd(a.length)]
  const CH = ['a', 'b', 'A', 'B', '1', '_', ' ', '\n', 'é', 'É', 's', 'k', '\u212a', '\u017f', '-', '.', '\u{10400}', '\u{10428}', '\ud801', 'ß', 'Σ', 'σ', 'ς']
  const ATOM = ['a', 'b', 'A', '.', '\\d', '\\w', '\\W', '\\s', '\\S', '\\D', '[ab]', '[^a]', '[a-z]', '[^\\w]', '[\\d_-]', '[]', '[^]', 'é', 's', 'k', 'σ', '\u{10400}', '\\u{61}', '\\x41', '\\u0062', '\\1', '\\2', '\\k<n>', '\\n', '\\-', '\\/', '/', '[/]', '[a-\\d]', '{', '}', ']', '\\cA', '\\c', '\\07', '\\8', '[\\b]', '[é-ü]', '[^k]', '[\\W]', '[Σ-σ]', '\\q', '\n']
  const Q = ['*', '+', '?', '{2}', '{1,2}', '{0,1}', '{2,}', '*?', '+?', '??', '{1,3}?', '{0}', '{2,1}']
  const term = (d) => {
    const r = rnd(20)
    let a
    if (d > 0 && r < 7) a = pick(['(', '(?:', '(', '(?=', '(?!', '(?<=', '(?<!', '(?<n>', '(?<m>']) + alt(d - 1) + (rnd(60) ? ')' : '')
    else if (r === 7) return pick(['^', '$', '\\b', '\\B'])
    else a = pick(ATOM)
    return rnd(3) ? a : a + pick(Q)
  }
  const seq = (d) => { let s = ''; for (let n = rnd(4); n-- >= 0;) s += term(d); return s }
  const alt = (d) => { let s = seq(d); while (rnd(4) === 0) s += '|' + (rnd(8) ? seq(d) : ''); return s }
  const FL = ['', '', 'i', 'g', 'u', 'iu', 'gi', 'm', 's', 'y', 'gy', 'gu', 'giu', 'v']
  const host = oracle(src).f
  for (const optimize of levels(0, 2, 3)) {
    const f = jz(src, { optimize }).exports.f, wrong = []
    for (let i = 0; i < 3000; i++) {
      const p = alt(3), fl = pick(FL), k = rnd(8)
      let s = ''; for (let n = rnd(12); n-- > 0;) s += pick(CH)
      if (/[uv]/.test(fl) && /[\ud800-\udbff][\udc00-\udfff]/.test(s)) s = s.replace(/[\ud800-\udbff][\udc00-\udfff]/g, 'Ж')
      const want = said(host, p, fl, s, k), got = said(f, p, fl, s, k)
      if (got !== want && !(got.includes('SyntaxError') && want.includes('SyntaxError')) && !got.includes('Duplicate capture group name')) wrong.push(`${JSON.stringify([p, fl, s, k])}: ${got}, not ${want}`)
    }
    is(wrong.slice(0, 5), [], `at ${optimize}`)
  }
})

// A constant pattern is a literal's, compiled with the program; one the grammar has not is read at the run and throws there.
test('regex at run time: a constant that is no pattern throws, as the same text of the run does', () => {
  const rows = [['('], ['a**'], ['*'], ['[z-a]'], ['(?<a>)(?<a>)'], ['{', 'u'], ['[(]', 'v'], ['a', 'gg'], ['a', 'q'], ['a', 'uv'], ['(?<=a)*'],
    ['\\k<b>(?<a>)'], ['a{2,1}'], ['(?<1>a)'], ['\\u{}', 'u'], ['\\u{110000}', 'u'], ['\\1', 'u'], ['\\a', 'u'], ['[\\d-z]', 'u'], ['(?a)'], ['(?-:a)'],
    [')'], ['(?=a)*', 'u'], [']', 'u'], ['[a-]', 'v'], ['[a!!b]', 'v'], ['[a'], ['\\'], ['a'], ['[a\\&\\-]', 'v'], ['(?:a|b)+', 'g']]
  const src = `const late = (s) => s === 'q' ? s : ''
export let f = (s = 'x') => [${rows.map(([p, fl = '']) => `() => new RegExp(${JSON.stringify(p)}, '${fl}'), () => new RegExp(${JSON.stringify(p)} + late(s), '${fl}')`)}]
  .map(make => { try { return String(make()) } catch (e) { return e.name } })`
  for (const optimize of levels(0, 2)) is(said(jz(src, { optimize }).exports.f), said(oracle(src).f), `at ${optimize}`)
})
