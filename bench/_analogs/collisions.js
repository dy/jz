// Moving points checked for meetings, a frame at a time: written here. Vectors as fresh objects, a balanced
// tree keyed by a cell.
import { mix, medianUs, printResult } from '../_lib/benchlib.js'
class V2 { constructor(x, y) { this.x = x; this.y = y } plus(o) { return new V2(this.x + o.x, this.y + o.y) } minus(o) { return new V2(this.x - o.x, this.y - o.y) }
  order(o) { const a = cmp(this.x, o.x); return a !== 0 ? a : cmp(this.y, o.y) } }
class V3 { constructor(x, y, z) { this.x = x; this.y = y; this.z = z } plus(o) { return new V3(this.x + o.x, this.y + o.y, this.z + o.z) } minus(o) { return new V3(this.x - o.x, this.y - o.y, this.z - o.z) }
  dot(o) { return this.x * o.x + this.y * o.y + this.z * o.z } sq() { return this.dot(this) } len() { return Math.sqrt(this.sq()) } times(k) { return new V3(this.x * k, this.y * k, this.z * k) } }
const cmp = (a, b) => a === b ? 0 : a < b ? -1 : a > b ? 1 : a === a ? 1 : -1
class Seq { constructor() { this.a = new Array(8); this.lo = 0; this.n = 0 }
  add(v) { if (this.n >= this.a.length) { const b = new Array(this.a.length * 2); for (let i = 0; i < this.n; i++) b[i] = this.a[i]; this.a = b } this.a[this.n] = v; this.n++ }
  at(i) { return i >= this.a.length ? null : this.a[i] } each(f) { for (let i = this.lo; i < this.n; i++) f(this.a[i]) } get size() { return this.n - this.lo } }
class Cell { constructor(k, v) { this.key = k; this.val = v; this.left = null; this.right = null; this.up = null; this.red = true }
  next() { let x = this; if (x.right !== null) { x = x.right; while (x.left !== null) x = x.left; return x } let y = x.up; while (y !== null && x === y.right) { x = y; y = y.up } return y } }
class Tree {
  constructor() { this.root = null }
  put(k, v) {
    let y = null, x = this.root
    while (x !== null) { y = x; const c = k.order(x.key); if (c < 0) x = x.left; else if (c > 0) x = x.right; else { const old = x.val; x.val = v; return old } }
    const z = new Cell(k, v); z.up = y
    if (y === null) this.root = z; else if (k.order(y.key) < 0) y.left = z; else y.right = z
    this.mend(z); return null
  }
  get(k) { let x = this.root; while (x !== null) { const c = k.order(x.key); if (c === 0) return x.val; x = c < 0 ? x.left : x.right } return null }
  mend(x) {
    while (x !== this.root && x.up.red) {
      const p = x.up, g = p.up
      if (p === g.left) { const u = g.right; if (u !== null && u.red) { p.red = false; u.red = false; g.red = true; x = g } else { if (x === p.right) { x = p; this.turnLeft(x) } x.up.red = false; g.red = true; this.turnRight(g) } }
      else { const u = g.left; if (u !== null && u.red) { p.red = false; u.red = false; g.red = true; x = g } else { if (x === p.left) { x = p; this.turnRight(x) } x.up.red = false; g.red = true; this.turnLeft(g) } }
    }
    this.root.red = false
  }
  turnLeft(x) { const y = x.right; x.right = y.left; if (y.left !== null) y.left.up = x; y.up = x.up; if (x.up === null) this.root = y; else if (x === x.up.left) x.up.left = y; else x.up.right = y; y.left = x; x.up = y }
  turnRight(y) { const x = y.left; y.left = x.right; if (x.right !== null) x.right.up = y; x.up = y.up; if (y.up === null) this.root = x; else if (y === y.up.left) y.up.left = x; else y.up.right = x; x.right = y; y.up = x }
  each(f) { if (this.root === null) return; let c = this.root; while (c.left !== null) c = c.left; while (c !== null) { f(c.key, c.val); c = c.next() } }
}
class Sign { constructor(n) { this.n = n } order(o) { return this.n === o.n ? 0 : this.n < o.n ? -1 : 1 } }
class Craft { constructor(sign, pos) { this.sign = sign; this.pos = pos } }
class Move { constructor(sign, a, b) { this.sign = sign; this.a = a; this.b = b } dir() { return this.b.minus(this.a) }
  meets(o) {
    const p = this.a, q = o.a, u = this.dir(), v = o.dir(), R = 1, a = v.minus(u).sq()
    if (a !== 0) {
      const b = 2 * p.minus(q).dot(u.minus(v)), c = -R * R + q.minus(p).sq(), D = b * b - 4 * a * c
      if (D < 0) return null
      const s = Math.sqrt(D), t1 = (-b - s) / (2 * a), t2 = (-b + s) / (2 * a)
      if (t1 <= t2 && (t1 <= 1 && 1 <= t2 || t1 <= 0 && 0 <= t2 || 0 <= t1 && t2 <= 1)) { const t = t1 <= 0 ? 0 : t1, x = p.plus(u.times(t)), y = q.plus(v.times(t)), m = x.plus(y).times(0.5); if (m.x >= 0 && m.x <= 1000 && m.y >= 0 && m.y <= 1000) return m }
      return null
    }
    const d = q.minus(p).len(); return d <= R ? p.plus(q).times(0.5) : null
  } }
class Meet { constructor(a, b, at) { this.a = a; this.b = b; this.at = at } }
const SIZE = 2, across = new V2(SIZE, 0), along = new V2(0, SIZE)
const cellOf = (p) => { const i = p.x / SIZE | 0, j = p.y / SIZE | 0; let x = SIZE * i, y = SIZE * j; if (p.x < 0) x -= SIZE; if (p.y < 0) y -= SIZE; return new V2(x, y) }
class Watch {
  constructor() { this.last = new Tree() }
  frame(craft) {
    const moves = new Seq(), seen = new Tree()
    craft.each(c => { let was = this.last.put(c.sign, c.pos); seen.put(c.sign, c); if (was === null) was = c.pos; moves.add(new Move(c.sign, was, c.pos)) })
    const gone = new Seq(); this.last.each((k, v) => { if (seen.get(k) === null) gone.add(k) })
    const cells = new Tree(); moves.each(m => this.lay(cells, m))
    const found = new Seq(); const full = new Seq(); cells.each((k, l) => { if (l.size > 1) full.add(l) })
    full.each(l => { for (let i = 0; i < l.size; i++) { const a = l.at(i); for (let j = i + 1; j < l.size; j++) { const b = l.at(j), m = a.meets(b); if (m !== null) found.add(new Meet(a.sign, b.sign, m)) } } })
    return found.size
  }
  lay(cells, m) { const seen = new Tree(); this.spread(cells, seen, cellOf(m.a), m, 0); this.spread(cells, seen, cellOf(m.b), m, 0) }
  spread(cells, seen, at, m, deep) {
    if (deep > 3 || !this.touches(at, m)) return
    if (seen.put(at, true) !== null) return
    let l = cells.get(at); if (l === null) { l = new Seq(); cells.put(at, l) } l.add(m)
    this.spread(cells, seen, at.minus(across), m, deep + 1); this.spread(cells, seen, at.plus(across), m, deep + 1); this.spread(cells, seen, at.minus(along), m, deep + 1); this.spread(cells, seen, at.plus(along), m, deep + 1)
  }
  touches(at, m) { const a = m.a, b = m.b, r = 0.5, x0 = a.x < b.x ? a.x : b.x, x1 = a.x < b.x ? b.x : a.x, y0 = a.y < b.y ? a.y : b.y, y1 = a.y < b.y ? b.y : a.y; return at.x + SIZE + r >= x0 && at.x - r <= x1 && at.y + SIZE + r >= y0 && at.y - r <= y1 }
}
class Fleet { constructor(n) { this.signs = new Seq(); for (let i = 0; i < n; i++) this.signs.add(new Sign(i)) }
  at(t) { const out = new Seq(), n = this.signs.size; for (let i = 0; i < n; i += 2) { out.add(new Craft(this.signs.at(i), new V3(t, Math.cos(t) * 2 + i * 3, 10))); out.add(new Craft(this.signs.at(i + 1), new V3(t, Math.sin(t) * 2 + i * 3, 10))) } return out } }
const run = (k) => { const f = new Fleet(60), w = new Watch(); let s = 0; for (let i = 0; i < k * 4; i++) s += w.frame(f.at(i / 10)); return s }

export let main = () => {
  let h = mix(0, run(60) | 0)
  const samples = new Float64Array(21)
  for (let i = 0; i < 21; i++) { const t0 = performance.now(); const v = run(60); samples[i] = performance.now() - t0; h = mix(h, v | 0) }
  printResult(medianUs(samples), h >>> 0, 60, 1, 21)
}
