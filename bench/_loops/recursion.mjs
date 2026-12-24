// Functions that call themselves (optimize/recurse.js splices a small one into itself).
export default {
  n: 1000, reps: 4,
  pre: `class Tree { constructor(v, l, r) { this.v = v; this.left = l; this.right = r } }
class Link { constructor(v, next) { this.v = v; this.next = next } }
const grow = (d, v) => d === 0 ? null : new Tree(v, grow(d - 1, v * 2), grow(d - 1, v * 2 + 1))
let root = null, head = null
const text = new Uint8Array(4096), height = new Int32Array(3), at = new Int32Array(64)
let pos = 0, end = 0, moves = 0, left = 0
export let init = () => {
  root = grow(12, 1)
  for (let i = 0; i < 1500; i++) head = new Link(i % 7, head)
  let put = (d) => { if (d === 0) { text[end++] = 48 + end % 10; return } text[end++] = 40; put(d - 1); put(d - 1); if (d % 2) put(0); text[end++] = 41 }
  put(8)
}
const sum = (n) => n === null ? 0 : n.v + sum(n.left) + sum(n.right)
const fib = (n) => n < 2 ? n : fib(n - 1) + fib(n - 2)
const place = (all, cols, d1, d2) => {
  if (cols === all) return 1
  let free = all & ~(cols | d1 | d2), count = 0
  while (free !== 0) { const bit = free & -free; free ^= bit; count += place(all, cols | bit, (d1 | bit) << 1, (d2 | bit) >> 1) }
  return count
}
const total = (l) => l === null ? 0 : l.v + total(l.next)
const value = () => {
  const c = text[pos++]
  if (c !== 40) return c - 48
  let s = 0
  while (text[pos] !== 41) s = (s * 3 + value()) | 0
  pos++
  return s
}
const move = (n, from, to) => {
  if (n === 0) return
  const other = 3 - from - to
  move(n - 1, from, other)
  const top = at[from * 16 + --height[from]]
  at[to * 16 + height[to]++] = top
  moves++
  move(n - 1, other, to)
}
const bits = (n) => n === 0 ? 0 : ((n & 1) + bits(n >>> 1)) | 0
const steps = (n, k) => n === 1 ? k : steps(n % 2 === 0 ? n / 2 : 3 * n + 1, k + 1)
const even = (n, k) => n === 0 ? k : 1 + odd(n - 1, k ^ n)
const odd = (n, k) => n === 0 ? -k : 2 + even(n - 1, k + n)
const spend = (n) => { let c = 0; while (n > 0 && spend(n - 1 - c) > c) c++; return n > 0 ? c + 1 : 0 }
const caught = (n) => { if (n === 0) throw 1; let r = 0; try { r = caught(n - 1) } catch (e) { r = n } return r + 1 }
const nest = (n) => n === 0 ? 0 : n - nest(nest(n - 1))
const deep = (n, a, b, c) => {
  if (n === 0) return a + b * c
  const p = a * 0.5 + b * 0.25, q = b * 0.75 - c * 0.125, r = c * 0.5 + a * 0.375
  const u = p * q + r, v = q * r - p, w = r * p + q
  const x = u > v ? u - v : v - u, y = v > w ? v - w : w - v, z = w > u ? w - u : u - w
  const k = x < y ? (y < z ? x : z < x ? z : x) : (x < z ? y : z < y ? z : y)
  const f = p * x + q * y + r * z, g = p * y - q * z + r * x, h = p * z + q * x - r * y
  const i = f < 1 ? f : 1 / f, j = g < 1 ? g : 1 / g, l = h < 1 ? h : 1 / h
  const m = deep(n - 1, i * 0.5 + k, j * 0.5 - k, l * 0.5)
  return m * 0.5 + f * i + g * j + h * l + p * u + q * v + r * w + x * y * z
}`,
  kernels: {
    'a tree summed, two calls under an add': 'return sum(root)',
    'a number of the two before it': 'return fib(18)',
    'a search over a mask, a call in a loop': 'return place(127, 0, 0, 0) + place(63, 0, 0, 0)',
    'nested lists read, a call in a loop': 'pos = 0; return value()',
    'disks moved, two calls as statements': 'moves = 0; height[0] = 11; height[1] = height[2] = 0; for (let i = 0; i < 11; i++) at[i] = 11 - i; move(11, 0, 2); return moves',
    'a list summed, the last call under an add': 'return total(head)',
    'bits counted, the last call under an add': 'let s = 0; for (let i = 0; i < 1000; i++) s = (s + bits(i * 77773)) | 0; return s',
    'a tail call': 'let s = 0; for (let i = 1; i < 100; i++) s += steps(i, 0); return s',
    'two functions that call each other': 'return even(1000, 1)',
    "a call in a loop's test": 'return spend(16)',
    'a call in a try': 'let s = 0; for (let i = 0; i < 20; i++) s += caught(50); return s',
    'a call in an argument of another': 'return nest(60)',
    "a large body near the stack's end": 'return deep(4000, 0.5, 0.25, 0.125)',
  },
}
