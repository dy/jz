// Arrays an object holds: a method reads its field again at each access, and each read asks whether the
// array moved as it grew. What the field holds, no call of the method changes.
// (a list searched by a helper then read by the index, a heap sifted, a queue drained, a stack machine's stack, rows of rows)
export default {
  pre: `const timeOf = (e) => e.late ? e.time + e.late : e.time
class List {
  constructor() { this.items = [] }
  add(e) { this.items.push(e); return this }
  find(t) {
    let k = -1
    for (let i = 0; i < this.items.length; i++) if (timeOf(this.items[i]) <= t) k = i
    return k
  }
  at(t) {
    const k = this.find(t)
    if (k < 0) return 0
    const a = this.items[k]
    if (k + 1 >= this.items.length) return a.value
    const b = this.items[k + 1]
    return a.value + (b.value - a.value) * (t - timeOf(a)) / (timeOf(b) - timeOf(a))
  }
}
const list = new List()
for (let i = 0; i < 6; i++) list.add({ late: 0, time: i, value: (i * 7) % 5 })
const before = (a, b) => a.at < b.at
class Heap {
  constructor() { this.a = [] }
  push(x) {
    this.a.push(x)
    let i = this.a.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (!before(this.a[i], this.a[p])) break
      const t = this.a[i]; this.a[i] = this.a[p]; this.a[p] = t
      i = p
    }
  }
  pop() {
    const top = this.a[0], last = this.a.pop()
    if (this.a.length > 0) {
      this.a[0] = last
      let i = 0
      for (;;) {
        let c = 2 * i + 1
        if (c >= this.a.length) break
        if (c + 1 < this.a.length && before(this.a[c + 1], this.a[c])) c++
        if (!before(this.a[c], this.a[i])) break
        const t = this.a[i]; this.a[i] = this.a[c]; this.a[c] = t
        i = c
      }
    }
    return top
  }
}
const heap = new Heap(), jobs = []
for (let i = 0; i < 512; i++) jobs.push({ at: (i * 181) % 509, id: i })
class Machine {
  constructor(code) { this.code = code; this.stack = [0, 0, 0, 0, 0, 0, 0, 0]; this.sp = 0 }
  push(v) { this.stack[this.sp++] = v }
  pop() { return this.stack[--this.sp] }
  run(x) {
    this.sp = 0
    for (let pc = 0; pc < this.code.length; pc++) {
      const op = this.code[pc]
      if (op === 0) this.push(x)
      else if (op === 1) this.push(this.pop() + this.pop())
      else if (op === 2) this.push(this.pop() * this.pop())
      else this.push(op)
    }
    return this.pop()
  }
}
const machine = new Machine([0, 0, 2, 3, 0, 2, 1, 5, 1, 0, 2, 7, 1])
class Grid {
  constructor(w, h) { this.rows = []; for (let y = 0; y < h; y++) { const r = []; for (let x = 0; x < w; x++) r.push((x * 3 + y * 5) % 7); this.rows.push(r) } }
  get(x, y) { return y < 0 || y >= this.rows.length || x < 0 || x >= this.rows[y].length ? 0 : this.rows[y][x] }
  around(x, y) { return this.get(x - 1, y) + this.get(x + 1, y) + this.get(x, y - 1) + this.get(x, y + 1) }
}
const grid = new Grid(64, 64)`,
  kernels: {
    'a list searched, then read': `let s = 0; for (let i = 0; i < 4096; i++) s += list.at(i / 700); return s`,
    'a heap filled and drained': `let s = 0; for (let i = 0; i < jobs.length; i++) heap.push(jobs[i]); while (heap.a.length > 0) s = (s * 31 + heap.pop().id) % 65521; return s`,
    'a stack machine': `let s = 0; for (let i = 0; i < 1024; i++) s += machine.run(i & 15); return s`,
    'rows of rows': `let s = 0; for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) s += grid.around(x, y) * grid.get(x, y); return s`,
  },
  reps: 40, n: 4096,
}
