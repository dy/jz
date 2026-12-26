// Programs of 64-bit values kept as two words, as a compiler without 64-bit integers writes them, drawn at random:
// four values of two words, each given the sum, the difference, the bits, a shift, a rotate or the product of others,
// every operation in a spelling drawn with it, under conditions, loops, labels and ways out of them, the high word of
// a call in a variable of the module, words read from memory and written to it. Which words are computed as one value
// is the compiler's choice (src/optimize/word-pairs.js), and the answer is Node's.
import test from 'tst'
import { population, sampled } from './_population.js'

let x = 0
const r = (n) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n }
const pick = (list) => list[r(list.length)]
const VALUES = ['a', 'b', 'c', 'd']

function program(seed) {
  x = seed * 2654435761 >>> 0 || 1
  let labels = 0
  const word = () => pick(['0', '1', '-1', '2147483647', '-2147483648', '65535', '-1640531535', '7'])
  const less = (p, q) => r(3) ? `${p} >>> 0 < ${q} >>> 0` : `${q} >>> 0 > ${p} >>> 0`
  const carry = (c) => pick([`(${c} ? 1 : 0)`, `(${c})`, `(${c} ? 1 : 0)`])
  // the low and the high word of an operand
  const operand = () => {
    const p = pick(VALUES)
    if (r(7) === 0) return [word(), word()]
    if (r(9) === 0) return ['M[i * 2 & 62]', 'M[(i * 2 & 62) + 1]']
    if (r(12) === 0) return [p + 'l', '0']
    if (r(12) === 0) return [p + 'l', `${p}l >> 31`]
    return r(16) === 0 ? [p + 'h', p + 'l'] : [p + 'l', p + 'h']
  }
  const step = (deep) => {
    const z = pick(VALUES), q = pick(VALUES), [xl, xh] = operand(), [yl, yh] = operand(), k = 1 + r(31), to = (l, h) => `${z}l = ${l}; ${z}h = ${h};`
    const inner = () => step(true), odd = () => pick(['i & 1', `${xl} > ${yl}`]), other = () => pick(['i & 2', less(xl, yl)])
    const wraps = less('t', r(2) ? xl : yl), sum = `t = ${xl} + ${yl} | 0;`, high = `${xh} + ${yh}`, under = less(xl, yl), product = `mul(${xl}, ${xh}, ${yl}, ${yh})`
    return pick([
      () => pick([`${sum} ${z}h = ${high} + ${carry(wraps)} | 0; ${z}l = t;`, `${sum} u = ${high} | 0; ${z}h = ${wraps} ? u + 1 | 0 : u; ${z}l = t;`,
        `${sum} u = (${high} | 0) + ${carry(wraps)} | 0; ${to('t', 'u')}`, `${sum} u = ${high} | 0; if (${wraps}) u = u + 1 | 0; ${to('t', 'u')}`]),
      () => `${sum} ${z}h = ${high} + ${carry(wraps)} | 0; ${z}l = t;`,
      () => pick([`u = ${xh} - ${yh} - ${carry(under)} | 0; ${to(`${xl} - ${yl} | 0`, 'u')}`, `u = ${xh} - (${yh} + ${carry(under)} | 0) | 0; ${to(`${xl} - ${yl} | 0`, 'u')}`,
        `t = ${xh} - ${carry(under)} | 0; t = t - ${yh} | 0; ${to(`${xl} - ${yl} | 0`, 't')}`]),
      () => { const o = pick(['^', '^', '&', '|']); return `t = ${xl} ${o} ${yl}; u = ${xh} ${o} ${yh}; ${to('t', 'u')}` },
      () => `t = ${xl} ^ ~${yl} & ${z}l; u = ${xh} ^ ~${yh} & ${z}h; ${to('t', 'u')}`,
      () => { const j = pick(['|', '|', '^', '+']); return `t = (${xl} >>> ${k}) ${j} (${xh} << ${32 - k}) | 0; u = (${xh} >>> ${k}) ${j} (${xl} << ${32 - k}) | 0; ${r(2) ? to('t', 'u') : to('u', 't')}` },
      () => `t = ${xl} >>> ${k} | ${xh} << ${32 - k}; ${z}h = ${xh} ${pick(['>>>', '>>'])} ${k}; ${z}l = t;`,
      () => `t = ${xh} << ${k} | ${xl} >>> ${32 - k}; ${to(`${xl} << ${k}`, 't')}`,
      () => pick([`t = ${xl}; ${to(xh, 't')}`, to(`${xh} >>> ${k}`, '0'), `t = ${xl} << ${k}; ${to('0', 't')}`]),
      () => pick([`t = ${product}; ${z}h = HI; ${z}l = t;`, `u = ${product} ^ HI; t = HI; ${to('u', 't')}`, `t = mul(${xl} << 1 & -2, 1 & (${xh} << 1 | ${xl} >>> 31), ${yl}, 0); ${z}h = HI; ${z}l = t;`,
        `${z}l = mul(${xl}, ${xh}, 38, 0) + mul(${yl}, ${yh}, ${yl}, ${yh}) | 0; ${z}h = HI;`,
        `if (${product} & ${1 + r(3)}) { t = mul(${yl}, ${yh}, 19, 0); ${z}h = HI; ${z}l = t }${r(2) ? ` else ${z}h = HI;` : ''}`,
        `if ((t = ${product}) > ${yl}) ${z}h = HI; else { HI = ${xl}; ${z}l = t }`]),
      () => `t = rot(${xl}, ${xh}, ${r(64)}); ${z}h = HI; ${z}l = t;`,
      () => pick([`${z}l = ${z}l + 1 | 0;`, `${z}h = ${z}h ^ ${xl};`, `M[i & 63] = ${xl}; M[i + 1 & 63] = ${xh};`, `M[i * 2 & 62] = ${xl}; M[(i * 2 & 62) + 1] = ${xh};`, `${sum} ${z}h = ${less('t', xl)} ? 1 : 0; ${z}l = t;`]),
      // a carry chosen by arms that do something beside
      () => pick([`${sum} u = ${high} | 0; ${z}h = ${wraps} ? (${q}l = ${q}l ^ ${word()}, u + 1 | 0) : u; ${z}l = t;`, `${sum} u = ${high} | 0; ${z}h = ${wraps} ? (HI = t, M[i & 63] = u, u + 1 | 0) : (HI = u, u); ${z}l = t;`,
        `${z}h = (${z}l = ${z}l + 1 | 0) ? ${z}h : ${z}h + 1 | 0;`, `${sum} ${z}h = ${wraps} ? (u = ${high} | 0) + 1 | 0 : (u = ${high} | 0); ${z}l = t; ${q}h = ${q}h ^ u;`]),
      ...deep ? [] : [
        () => { const n = ++labels; return `o${n}: { if (${odd()}) { if (${other()}) break o${n}; ${inner()} }${r(2) ? ` else { ${inner()} }` : ''} ${inner()} ${inner()} }` },
        () => { const n = ++labels; return `p${n}: { q${n}: { if (${odd()}) { ${r(2) ? inner() : ''} if (${other()}) break ${pick(['p', 'q'])}${n}; ${inner()} } else { ${inner()} } ${inner()} ${r(3) ? `break p${n}` : ''} } ${inner()} ${inner()} }` },
        () => `if (${pick([odd(), under])}) { ${inner()} ${inner()} }${r(2) ? ` else { ${inner()} }` : ''}`,
        () => `for (let j = 0; j < ${1 + r(4)}; j++) { ${inner()} ${inner()} ${r(3) ? '' : `if (al === ${word()}) break;`} }`,
        () => `if (${xl} === ${yl}) { ${inner()} ${r(3) ? 'continue' : 'break'} }`,
        () => `{ let k = 0; while (true) { ${inner()} if (${pick(['al & 4', 'bh > al', 'cl === dh'])}) { ${inner()} break } ${inner()} if (++k > ${r(4)}) break } }`,
      ],
    ])()
  }
  const body = Array.from({ length: 2 + r(8) }, () => step(false)).join('\n    ')
  return `const M = new Int32Array(64); let HI = 0
const mul = (al, ah, bl, bh) => { const x = al & 65535, y = al >>> 16, z = bl & 65535, w = bl >>> 16; let t = Math.imul(z, x); const lo = t & 65535; t = Math.imul(z, y) + (t >>> 16) | 0; const u = t >>> 16; t = Math.imul(w, x) + (t & 65535) | 0; HI = (Math.imul(w, y) + u | 0) + (t >>> 16) + Math.imul(al, bh) + Math.imul(ah, bl) | 0; return lo | t << 16 }
const rot = (l, h, n) => { let t = 0; if ((n &= 63) >= 32) { t = l; l = h; h = t; n -= 32 } if (n) { t = l << n | h >>> 32 - n; h = h << n | l >>> 32 - n; l = t } HI = h; return l }
export const f = (n, s) => {
  let al = s | 0, ah = s ^ 0x55555555, bl = Math.imul(s, 77), bh = bl ^ 1234567, cl = bh * 3 | 0, ch = cl ^ 99, dl = ch - 7 | 0, dh = dl ^ -1, t = 0, u = 0
  HI = 0
  for (let i = 0; i < 64; i++) M[i] = Math.imul(i + s | 0, -1640531535)
  for (let i = 0; i < n; i++) {
    ${body}
  }
  for (let i = 0; i < 64; i++) t = Math.imul(t ^ M[i], 16777619)
  return [al, ah, bl, bh, cl, ch, dl, dh, t, HI].join()
}`
}

const args = [0, 1, 2, 7, 40].flatMap(n => [0, 1, -1, 2147483647, -2147483648, 123456789].map(s => [n, s]))
const all = Array.from({ length: 480 }, (_, n) => ({ name: `program ${n}`, src: program(n + 1), args })), CHUNK = { own: ['M', 'HI', 'mul', 'rot'], chunk: 20 }
test(sampled('values of two words: as Node'), () => {
  population('word pairs', all.filter((_, i) => i % 3 !== 2), { configs: ['speed'], ...CHUNK })
  population('word pairs, level 2', all.filter((_, i) => i % 3 !== 0), { configs: [2], ...CHUNK })
  population('word pairs, level 0 and the size tier', all.filter((_, i) => i % 3 === 0), { configs: [0, 'size'], ...CHUNK })
})
