// TEMP-PROBE (measurement only, never a bench source): the disks kernel of frames.mjs with one construct taken out at a time.
export const mk = (o = {}) => `class Disk { constructor(size) { this.size = size; this.next = null } }
class Piles {
  constructor() { this.piles = ${o.lit ? '[null, null, null]' : 'new Array(3).fill(null)'}; this.moves = 0 }
  push(disk, pile) {
    const top = this.piles[pile]
    ${o.nothrow ? '' : `if (top !== null && disk.size >= top.size) throw new Error('a larger disk on a smaller')`}
    disk.next = top; this.piles[pile] = disk
  }
  pop(pile) {
    const top = this.piles[pile]
    ${o.nothrow ? '' : `if (top === null) throw new Error('an empty pile')`}
    this.piles[pile] = top.next; ${o.nonull ? '' : 'top.next = null'}
    return top
  }
  moveTop(from, to) { this.push(this.pop(from), to); this.moves++ }
  move(n, from, to) {
    ${o.intp ? 'n = n | 0; from = from | 0; to = to | 0' : ''}
    if (n === 1) this.moveTop(from, to)
    else { const other = 3 - from - to; this.move(n - 1, from, other); this.moveTop(from, to); this.move(n - 1, other, to) }
  }
}`
export const body = `const p = new Piles()
    for (let i = 12; i >= 0; i--) p.push(new Disk(i), 0)
    p.move(13, 0, 1)
    return p.moves`
export const set = (name, o) => ({ n: 8191, reps: 60, pre: mk(o), kernels: { [name]: body } })
