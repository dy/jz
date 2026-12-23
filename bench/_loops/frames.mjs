// Calls whose frame has work on some paths only (optimize/arena-rewind.js, where a conditional frame enters): a
// call that takes none of them neither saves the heap's mark and the flag nor puts them back. Four shapes, each a
// recursion so the calls stay calls: disks moved between piles, whose only allocation is the error of a rule broken
// and whose other places are the runtime's own (a key that names no element, the note of a store's barrier); keys
// put into a search tree, a node made where the descent ends, in an arm only the function's tail follows; a list
// walked making a pair at every link but the last, the body past an early return, where the entry moves whole and
// nothing is saved; and jobs queued, a store of the program's own in the arm nearly every call takes, where the
// frame has work either way and an entry by the kernel there would be the frame's top again and a call.
export default {
  n: 8191, reps: 60,
  pre: `class Disk { constructor(size) { this.size = size; this.next = null } }
class Piles {
  constructor() { this.piles = new Array(3).fill(null); this.moves = 0 }
  push(disk, pile) {
    const top = this.piles[pile]
    if (top !== null && disk.size >= top.size) throw new Error('a larger disk on a smaller')
    disk.next = top; this.piles[pile] = disk
  }
  pop(pile) {
    const top = this.piles[pile]
    if (top === null) throw new Error('an empty pile')
    this.piles[pile] = top.next; top.next = null
    return top
  }
  moveTop(from, to) { this.push(this.pop(from), to); this.moves++ }
  move(n, from, to) {
    if (n === 1) this.moveTop(from, to)
    else { const other = 3 - from - to; this.move(n - 1, from, other); this.moveTop(from, to); this.move(n - 1, other, to) }
  }
}
class Node { constructor(key) { this.key = key; this.left = null; this.right = null } }
const put = (node, key) => {
  if (key < node.key) { if (node.left === null) node.left = new Node(key); else put(node.left, key) }
  else if (node.right === null) node.right = new Node(key)
  else put(node.right, key)
}
const depth = (node) => { if (node === null) return 0; const l = depth(node.left), r = depth(node.right); return 1 + (l > r ? l : r) }
class Link { constructor(v, next) { this.v = v; this.next = next } }
const pairs = (link, out) => {
  if (link === null) return 0
  const pair = [link.v, link.v + 1]
  if (link.v % 64 === 0) out.push(pair)
  return pair[1] + pairs(link.next, out)
}
class Job { constructor(v) { this.v = v } }
let jobs = [], held = []
const post = (k, v, n) => {
  let r = 0
  if (k === null) { held.push(new Job(v)); r = 1 }
  else jobs.push(k)
  return n === 0 ? r : r + post(n % 512 === 0 ? null : jobs[0], v + 1, n - 1)
}
const N = 8191
const keys = new Int32Array(N)
export let init = () => { let s = 12345; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; keys[i] = (s >> 8) & 0xfffff } }`,
  kernels: {
    'disks between piles, an error made only to be thrown': `const p = new Piles()
    for (let i = 12; i >= 0; i--) p.push(new Disk(i), 0)
    p.move(13, 0, 1)
    return p.moves`,
    'keys into a search tree, a node made at a leaf': `const root = new Node(keys[0])
    for (let i = 1; i < N; i++) put(root, keys[i])
    return depth(root)`,
    'a list walked, a pair made at every link': `let list = null
    for (let i = 0; i < 1024; i++) list = new Link(keys[i], list)
    let t = 0
    for (let r = 0; r < 8; r++) { const out = []; t = (t + pairs(list, out) + out.length) | 0 }
    return t`,
    'jobs queued, a store in the arm nearly every call takes': `jobs = []; held = []
    return post(new Job(0), 0, 4095) + jobs.length + held.length`,
  },
}
