// A store that reaches an object through a receiver the summary cannot name: an element read by
// an index the host gives, a value of several kinds. Two objects of one class are made by two
// `new` in one function, so they are two construction sites of one layout; the store goes
// through `boxes[c]`, and each object's field is read by name after it. The summary held a class
// member's receiver to the layout's first site alone, and did not see a builtin's store into
// such a target: the other object's field kept its kind, and `typeof b1.v === 'number'` was
// answered at compile time. Each program is run against Node.
import test from 'tst'
import { is } from 'tst/assert.js'
import { oracle, jz } from './util.js'

// what each object's field is after the store: undefined, a number, a string
const SEEN = `(b1.v === undefined ? 1 : 0) + (typeof b1.v === 'number' ? 10 : 0) + (typeof b1.v === 'string' ? 100 : 0) +
    (b0.v === undefined ? 1000 : 0) + (typeof b0.v === 'number' ? 10000 : 0) + (typeof b0.v === 'string' ? 100000 : 0)`
// `c` picks the object, `i` the value: past the buffer's end a typed read is undefined
const PROGRAM = (cls, store, head = '') => `${cls}
const buf = new Float64Array(2)
${head}export let run = (c, i) => {
  const b0 = new Box(1), b1 = new Box(2)
  const boxes = [b0, b1]
  ${store}
  return ${SEEN}
}`
const CALLS = [[1, 5], [0, 7], [1, 0], [0, 1]]
const same = (src, calls = CALLS) => {
  const want = oracle(src).run
  for (const optimize of [undefined, 'speed', 'size']) {
    const run = jz(src, optimize === undefined ? {} : { optimize }).exports.run
    for (const a of calls) is(run(...a), want(...a), `${JSON.stringify(optimize) ?? 'the leg'}: run(${a.join(', ')})`)
  }
}
const BOX = 'class Box { constructor(v) { this.v = v } }'
const PUT = 'class Box { constructor(v) { this.v = v }\n  put(a, i) { this.v = a[i] } }'

test('unnamed receivers: a member called through one stores into every site of its class', () => {
  same(PROGRAM(PUT, 'boxes[c].put(buf, i)'))
  same(PROGRAM(PUT, 'boxes[c]?.put(buf, i)'))
  // through a helper's parameter, and through a closure the member makes
  same(PROGRAM(PUT, 'apply(boxes[c], buf, i)', 'const apply = (o, a, i) => o.put(a, i)\n'))
  same(PROGRAM('class Box { constructor(v) { this.v = v }\n  put(a, i) { const g = () => { this.v = a[i] }; g() } }', 'boxes[c].put(buf, i)'))
})

test('unnamed receivers: a setter, and a member a subclass inherits', () => {
  same(PROGRAM('class Box { constructor(v) { this.v = v }\n  set val(x) { this.v = x }\n  get val() { return this.v } }', 'boxes[c].val = buf[i]'))
  same(`class Base { constructor(v) { this.v = v }
  put(a, i) { this.v = a[i] } }
class Box extends Base { constructor(v) { super(v); this.w = 0 } }
const buf = new Float64Array(2)
export let run = (c, i) => {
  const b0 = new Box(1), b1 = new Box(2), b2 = new Base(3)
  const boxes = [b0, b1, b2]
  boxes[c].put(buf, i)
  return ${SEEN} + (b2.v === undefined ? 1000000 : 0)
}`, [...CALLS, [2, 5], [2, 0]])
})

test('unnamed receivers: a member read as a value and called leaves with the read', () => {
  // (the member read off an object is bound to it: a divergence jz documents, and the call's own
  // receiver here is that object)
  same(PROGRAM(PUT, 'const m = boxes[c].put; m.call(boxes[c], buf, i)'))
})

test('unnamed receivers: Object.assign stores each slot of its source through the target', () => {
  same(PROGRAM(BOX, 'Object.assign(boxes[c], { v: buf[i] })'))
  // a source of two shapes, one of them a string and a name the class does not hold
  same(PROGRAM(BOX, "Object.assign(boxes[c], i > 3 ? { v: undefined } : { v: 'a', z: 1 })"))
  // a source of a shape the summary names: an object of the class, and a literal bound to a name;
  // then one holding the name beside its slots, stored under a computed key
  same(PROGRAM(BOX, 'Object.assign(boxes[c], new Box(buf[i]))'))
  same(PROGRAM(BOX, 'const patch = { v: 0 }; patch.v = buf[i]; Object.assign(boxes[c], patch)'))
  same(PROGRAM(BOX, 'const patch = { a: 1 }; patch[key(i)] = buf[i]; Object.assign(boxes[c], patch)', "const key = (i) => i > 100 ? 'w' : 'v'\n"))
  // (a name the source's shape does not hold, put there by a function that takes any object)
  same(PROGRAM(BOX, 'const patch = { a: 1 }; tag(patch, buf[i]); tag(boxes, 0); Object.assign(boxes[c], patch)', 'const tag = (o, x) => { o.v = x }\n'))
  // objects of a literal's shape, in the function and at the module's level
  same(`const buf = new Float64Array(2)
export let run = (c, i) => {
  const b0 = { v: 1 }, b1 = { v: 2 }
  const boxes = [b0, b1]
  Object.assign(boxes[c], { v: buf[i] })
  return ${SEEN}
}`)
  same(`const buf = new Float64Array(2)
const b0 = { v: 1 }, b1 = { v: 2 }, boxes = [b0, b1]
export let run = (c, i) => {
  Object.assign(boxes[c], { v: buf[i] })
  return ${SEEN}
}`)
})

test('unnamed receivers: Object.defineProperty stores its value under a literal key and under a computed one', () => {
  same(PROGRAM(BOX, "Object.defineProperty(boxes[c], 'v', { value: buf[i] })"))
  same(PROGRAM(BOX, 'Object.defineProperty(boxes[c], key(i), { value: buf[i] })', "const key = (i) => i > 100 ? 'w' : 'v'\n"))
  same(PROGRAM(BOX, "Object.defineProperties(boxes[c], { v: { value: i > 3 ? undefined : 'a' } })"))
})

test('unnamed receivers: a target that is an object or a string, and a source of no one shape', () => {
  // (`t` is one of the two objects beside a string: the kind keeps the objects in a cell of its own)
  const beside = (store) => `${BOX}
const buf = new Float64Array(2)
const key = (i) => i > 100 ? 'w' : 'v'
export let run = (c, i) => {
  const b0 = new Box(1), b1 = new Box(2)
  const t = c > 0 ? b1 : c < 0 ? b0 : 'none'
  if (c !== 0) ${store}
  return ${SEEN}
}`
  const calls = [[1, 5], [-1, 7], [1, 0], [0, 5], [-1, 0]]
  same(beside('Object.assign(t, { v: buf[i] })'), calls)
  // a member called through it: the objects the cell holds are its receivers; and through an
  // element by the host's index beside a string, whose objects the summary lost
  same(beside('t.put(buf, i)').replace(BOX, PUT), calls)
  same(PROGRAM(PUT, "const t = i > 100 ? 'none' : boxes[c]; if (typeof t !== 'string') t.put(buf, i)"))
  // a string or one object first, then an element by the host's index joined in
  same(PROGRAM(PUT, "let t = i > 100 ? 'none' : b0; if (i !== 3) t = boxes[c]; if (typeof t !== 'string') t.put(buf, i)"), [...CALLS, [1, 3], [0, 3]])
  same(beside('Object.defineProperty(t, key(i), { value: buf[i] })'), calls)
  // the source an object of one of two shapes, or a number: every name may be stored
  same(PROGRAM(BOX, 'Object.assign(boxes[c], any(i))', "const any = (i) => i > 3 ? { v: undefined } : i > 1 ? 7 : { v: 'a' }\n"), [[1, 5], [0, 7], [1, 0], [0, 2], [1, 3]])
})

test('unnamed receivers: a descriptor\'s value that is null or undefined is what the store puts there', () => {
  // (a target of known shape: the value's kind was read without its missing values, and the field
  // stayed the number its literal gave it)
  same(`export let run = (c, i) => {
  const o = { v: 1, w: 2 }
  Object.defineProperty(o, 'v', { value: i > 3 ? undefined : null })
  return (o.v === undefined ? 1 : 0) + (o.v === null ? 10 : 0) + (typeof o.v === 'number' ? 100 : 0) + c * 0
}`)
})

test('unnamed receivers: each way an object reaches a value of unknown kind, a member called through it', () => {
  // The member's receiver is the objects the summary lost sight of, and no other: these hold the
  // summary to losing an object's site wherever it flows into a value it cannot name.
  const through = (call, head = '') => `${PUT}
const buf = new Float64Array(2)
${head}export let run = (c, i) => {
  const b0 = new Box(1), b1 = new Box(2)
  ${call}
  return ${SEEN}
}`
  for (const [call, head] of [
    ['try { throw (c > 0 ? b1 : b0) } catch (e) { e.put(buf, i) }'],
    ["const m = new Map(); m.set('a', b0); m.set('b', b1); m.get(c > 0 ? 'b' : 'a').put(buf, i)"],
    ['table[c & 1](c > 0 ? b1 : b0).put(buf, i)', 'const id = (x) => x\nconst table = [id, (x) => x]\n'],
    ['let k = 0; for (const b of each(b0, b1)) { if (k === c) b.put(buf, i); k++ }', 'function* each(a, b) { yield a; yield b }\n'],
    ['const o = { x: b0, y: b1 }; const { x, y } = o; const pick = c > 0 ? [y] : [x]; const [t] = pick; t.put(buf, i)'],
    ['const rest = (...xs) => xs[c > 0 ? 1 : 0]; rest(b0, b1).put(buf, i)'],
    ["const s = new Set([b0, b1]); let k = 0; s.forEach((b) => { if (k++ === c) b.put(buf, i) }); const d = {}; d['k' + c] = c > 0 ? b1 : b0; d['k' + c].put(buf, i + 1)"],
    ["const j = JSON.parse(c > 0 ? '1' : '0'); const all = [b0, b1, 5, 's']; const t = all[j]; if (typeof t === 'object') t.put(buf, i)"],
  ]) same(through(call, head))
})

test('unnamed receivers: a store by name, by a computed key and through a static helper were seen, and are', () => {
  same(PROGRAM(BOX, 'boxes[c].v = buf[i]'))
  same(PROGRAM(BOX, 'boxes[c][key(i)] = buf[i]', "const key = (i) => i > 100 ? 'w' : 'v'\n"))
  same(PROGRAM('class Box { constructor(v) { this.v = v }\n  static put(o, a, i) { o.v = a[i] } }', 'Box.put(boxes[c], buf, i)'))
})
