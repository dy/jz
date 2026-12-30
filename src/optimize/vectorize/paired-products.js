/**
 * Two products of half words that one sum of words takes in turn are one operator: `i32x4.dot_i16x8_s` multiplies
 * eight half words by eight and adds the products two by two.
 *
 * A convolution's strip sums its receptive field a weight at a time, `acc + x0 * w0 + x1 * w1`, in one sum or a
 * statement each, every product made in half words and widened, `i32x4.extmul_low_i16x8_s` and its twin of the high
 * half. Interleaved, the factors `x0 x1` by the pair of weights `w0 w1` give the lanes of both products added, in one
 * `pmaddwd` where the multiply that widens is a `pmullw`, a `pmulhw` and an unpack on x64.
 *
 * @module optimize/vectorize/paired-products
 */
import { cloneNode, walkAst } from '../../ast.js'
import { isArr } from './node-utils.js'

const PRODUCT = /^i32x4\.extmul_(low|high)_i16x8_s$/, CONTROL = /^(?:if|block|loop|br|br_if|br_table|return)$/, WRITES = /\.store|^call|^memory\./
const isGet = (n) => isArr(n) && n[0] === 'local.get'
const halfOf = (n) => isArr(n) ? PRODUCT.exec(n[0])?.[1] ?? null : null
const some = (n, f) => isArr(n) && (f(n) || n.some((c, i) => i > 0 && some(c, f)))
const zip = (a, b, half) => ['i8x16.shuffle', ...Array.from({ length: 16 }, (_, k) => String((k >> 2) * 2 + (k & 1) + (k & 2 ? 16 : 0) + (half === 'high' ? 8 : 0))), a, b]
/** The lanes of the products `p` and `q` of one half, added; `made`: what a local is a splat of. */
const both = (p, q, half, made) => {
  const splat = (n) => n[0] === 'i16x8.splat' ? n[1] : isGet(n) ? made.get(n[1]) : null, u = splat(p[2]), v = splat(q[2])
  const by = u && v ? ['i32x4.splat', ['i32.or', ['i32.and', cloneNode(u), ['i32.const', '65535']], ['i32.shl', cloneNode(v), ['i32.const', '16']]]] : zip(cloneNode(p[2]), cloneNode(q[2]), half)
  return ['i32x4.dot_i16x8_s', zip(cloneNode(p[1]), cloneNode(q[1]), half), by]
}
const isSum = (n) => isArr(n) && n[0] === 'i32x4.add'
const termsOf = (n) => isSum(n) ? [...termsOf(n[1]), ...termsOf(n[2])] : [n]
/** `n` with the products of each of its sums two at a time. */
const inSums = (n, made) => {
  if (!isArr(n)) return n
  if (isSum(n) && isSum(n[1]) | isSum(n[2])) {
    const terms = termsOf(n)
    if (terms.filter(halfOf).length > 1 && !some(n, c => c[0] === 'local.tee' || CONTROL.test(c[0]) || WRITES.test(c[0]))) {
      const open = {}, out = []
      for (const t of terms) {
        const half = halfOf(t), p = half && open[half]
        if (p != null) { out[p] = both(out[p], t, half, made); open[half] = null }
        else { if (half) open[half] = out.length; out.push(t) }
      }
      if (out.length < terms.length) return out.reduce((a, b) => ['i32x4.add', a, b])
    }
  }
  for (let i = 1; i < n.length; i++) n[i] = inSums(n[i], made)
  return n
}

/** The statements `body` of a strip, its sums of such products taken two at a time. */
export const pairedProducts = (body) => {
  const out = [], open = new Map(), made = new Map()   // the sums whose last product waits for another; what a local is a splat of
  const touch = (name) => {
    open.delete(name)
    for (const [k, { p }] of open) if (p[1][1] === name || p[2][1] === name) open.delete(k)
    made.delete(name)
    for (const [k, e] of made) if (some(e, c => c[0] === 'local.get' && c[1] === name)) made.delete(k)
  }
  for (const s of body) {
    const name = isArr(s) && s[0] === 'local.set' ? s[1] : null
    inSums(s, made)
    const sum = name && isSum(s[2]) ? s[2] : null, p = sum?.[2], half = halfOf(p)
    if (half && isGet(p[1]) && isGet(p[2]) && !some(sum[1], c => c[0] === 'local.tee')) {
      const own = isGet(sum[1]) && sum[1][1] === name, first = own && open.get(name)
      if (first && first.half === half) {
        out[first.at] = first.own ? null : ['local.set', name, first.from]
        out.push(['local.set', name, ['i32x4.add', sum[1], both(first.p, p, half, made)]])
        touch(name)
        continue
      }
      walkAst(['', sum[1]], { enter: c => { if (c[0] === 'local.get') open.delete(c[1]) } })
      touch(name)
      open.set(name, { at: out.length, half, p, from: sum[1], own })
      out.push(s)
      continue
    }
    let acts = false
    walkAst(['', s], { enter: c => {
      if (CONTROL.test(c[0])) acts = true
      else if (WRITES.test(c[0])) made.clear()
      else if (c[0] === 'local.get') open.delete(c[1])
      else if (c[0] === 'local.set' || c[0] === 'local.tee') touch(c[1])
    } })
    if (acts) { open.clear(); made.clear() }
    else if (name && s[2][0] === 'i16x8.splat') made.set(name, s[2][1])
    out.push(s)
  }
  return out.filter(Boolean)
}
