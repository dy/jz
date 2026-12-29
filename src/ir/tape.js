/**
 * The IR tape: a module, or one function, as parallel typed arrays.
 *
 * Every node is an index. Columns: `op` (an interned name for an instruction;
 * a negative marker for an atom: string, number, bigint, null, undefined,
 * boolean, a byte blob), `a` (first child), `next` (next sibling), `ty`
 * (interned result type, 0 for none), `imm` (number payload), `sym` (interned
 * string payload), `sid` (schema id, NONE for none). A pass is a loop over
 * indices; a rewrite links children; nothing is looked up by name at emission.
 *
 * The tape enters the pipeline between the last WAT-array pass and watr:
 * `fromWat` decodes the assembled module, tape passes run, `toWat` encodes
 * it back. Each WAT-array pass ported here deletes its array version; when
 * emit builds the tape directly the decoder goes. Until then the facts
 * carried across are the result type (`.type`), the schema id
 * (`.schemaSid`), the source position (`.sourceLoc`) and, on an indirect
 * call, the table slots of the closures it can reach and its source position
 * (`.slots`, `.site`), which the fixed-memory proof reads after link; the
 * other expando facts end at the boundary, nothing after it reads them.
 *
 * @module ir/tape
 */

export const OP_STR = -1, OP_NUM = -2
const OP_BIG = -3, OP_NULL = -4, OP_UNDEF = -5, OP_BOOL = -6, OP_BYTES = -7
/** A `[null, …]` node: the reserved intern id of the empty name. */
const OP_NULLHEAD = 0
export const NONE = -1

const INIT = 1 << 12

/** The one tape. Scratch: the columns are allocated per compile (`resetTape`),
 *  reserved for the decoded tree in one step, then grown by doubling; nothing
 *  is kept between compiles. `T` itself is module state, allocated at init: in
 *  the self-hosted compiler a column kept in it is a pointer into the arena
 *  that `_clear()` and a checkpoint rewind, dangling for the next compile,
 *  which no heal restores (the same class as `clearDollar`, src/ir/vars.js). */
export const T = {
  n: 0,
  op: new Int32Array(0),
  a: new Int32Array(0),
  next: new Int32Array(0),
  ty: new Int32Array(0),
  imm: new Float64Array(0),
  sym: new Int32Array(0),
  sid: new Int32Array(0),
  syms: [''],
  symId: new Map([['', 0]]),
  bigs: [],
  blobs: [],
  locations: null,
  calls: null,   // an indirect call's node → [its closures' slots, its source position]
}

const columns = (cap) => {
  T.op = new Int32Array(cap)
  T.a = new Int32Array(cap)
  T.next = new Int32Array(cap)
  T.ty = new Int32Array(cap)
  T.imm = new Float64Array(cap)
  T.sym = new Int32Array(cap)
  T.sid = new Int32Array(cap)
}

export function resetTape() {
  T.n = 0
  columns(0)
  T.syms = ['']
  T.symId = new Map([['', 0]])
  T.bigs = []
  T.blobs = []
  T.locations = null
  T.calls = null
}

/** The tape as data, its columns and the rest (the node count, symbols, atoms), and
 *  back: a large self-hosted compile carries the decoded module through its
 *  checkpoint as these, the tree it was decoded from left behind, the columns
 *  moving down past the rewind (scripts/self.js compileModule). */
export const tapeColumns = () => [T.op, T.a, T.next, T.ty, T.imm, T.sym, T.sid]
export const tapeState = () => ({ n: T.n, syms: T.syms, symId: T.symId, bigs: T.bigs, blobs: T.blobs, locations: T.locations, calls: T.calls })
export const restoreTape = (s, columns) => {
  const [op, a, next, ty, imm, sym, sid] = columns
  T.n = s.n; T.op = op; T.a = a; T.next = next; T.ty = ty; T.imm = imm; T.sym = sym; T.sid = sid
  T.syms = s.syms; T.symId = s.symId; T.bigs = s.bigs; T.blobs = s.blobs; T.locations = s.locations; T.calls = s.calls
}

export const intern = (s) => {
  let id = T.symId.get(s)
  if (id === undefined) { id = T.syms.length; T.syms.push(s); T.symId.set(s, id) }
  return id
}

/** Column capacity for `n` nodes and an eighth more, the room the passes' own
 *  nodes take. The decode reserves the tree it read in one step: a growth by
 *  doubling allocates twice the final size in all, and the self-hosted
 *  compiler's arena reclaims nothing. */
export const reserve = (n) => { if (n > T.op.length) grow(n + (n >> 3)) }
const grow = (cap = T.op.length * 2 || INIT) => {
  const { op, a, next, ty, imm, sym, sid } = T
  columns(cap)
  T.op.set(op); T.a.set(a); T.next.set(next); T.ty.set(ty); T.imm.set(imm); T.sym.set(sym); T.sid.set(sid)
}

/** Allocate a node with no children. */
export function node(op) {
  if (T.n === T.op.length) grow()
  const id = T.n++
  T.op[id] = op; T.a[id] = NONE; T.next[id] = NONE; T.ty[id] = 0; T.imm[id] = 0; T.sym[id] = NONE; T.sid[id] = NONE
  return id
}

export const str = (s) => { const id = node(OP_STR); T.sym[id] = intern(s); return id }
/** A string atom of an interned symbol. */
export const sym = (id) => { const a = node(OP_STR); T.sym[a] = id; return a }
export const num = (v) => { const id = node(OP_NUM); T.imm[id] = v; return id }
/** A byte blob (a custom section's payload), one atom. */
export const bytes = (b) => { const id = node(OP_BYTES); T.imm[id] = T.blobs.length; T.blobs.push(b); return id }
/** The text of the string atom at `id`, or null. */
export const text = (id) => id !== NONE && T.op[id] === OP_STR ? T.syms[T.sym[id]] : null
/** Unlink the child `old` of `parent`. */
export function remove(parent, old) {
  if (T.a[parent] === old) { T.a[parent] = T.next[old]; return }
  let c = T.a[parent]
  while (T.next[c] !== old) c = T.next[c]
  T.next[c] = T.next[old]
}

/** Append `child` as the last child of `parent`. */
export function push(parent, child) {
  let c = T.a[parent]
  if (c === NONE) { T.a[parent] = child; return child }
  while (T.next[c] !== NONE) c = T.next[c]
  T.next[c] = child
  return child
}

/** Replace the child `old` of `parent` with `id`, keeping the position. */
export function replace(parent, old, id) {
  T.next[id] = T.next[old]
  if (T.a[parent] === old) { T.a[parent] = id; return }
  let c = T.a[parent]
  while (T.next[c] !== old) c = T.next[c]
  T.next[c] = id
}

/** `to`, a node made in place of `from`, at its source position; returns `to`. */
export const carry = (from, to) => { if (T.locations?.has(from)) T.locations.set(to, T.locations.get(from)); return to }

/** A deep copy of the subtree at `id` (a sibling-less root). */
export function clone(id) {
  const c = node(T.op[id])
  T.ty[c] = T.ty[id]; T.imm[c] = T.imm[id]; T.sym[c] = T.sym[id]; T.sid[c] = T.sid[id]
  carry(id, c)
  if (T.calls?.has(id)) T.calls.set(c, T.calls.get(id))
  let prev = NONE
  for (let k = T.a[id]; k !== NONE; k = T.next[k]) { const kc = clone(k); if (prev === NONE) T.a[c] = kc; else T.next[prev] = kc; prev = kc }
  return c
}

/** Insert `id` after the child `prev` of `parent`, or first when `prev` is NONE. */
export function insertAfter(parent, prev, id) {
  if (prev === NONE) { T.next[id] = T.a[parent]; T.a[parent] = id; return }
  T.next[id] = T.next[prev]
  T.next[prev] = id
}

/** The nodes a WAT-array tree decodes to (a byte blob is one). */
const count = (x) => {
  if (!Array.isArray(x) || typeof x[0] === 'number') return 1
  let n = 1
  for (let i = 1; i < x.length; i++) n += count(x[i])
  return n
}

/** Decode a WAT-array tree into the tape; returns the root index. The tree is
 *  read, not taken: an array it shares decodes into a node at each use (the tape is
 *  a tree), and emptying arrays would reclaim nothing where it matters, in the
 *  self-hosted compiler's arena. The columns are reserved for the whole tree first. */
export function fromWat(x) {
  reserve(T.n + count(x))
  return decode(x)
}
function decode(x) {
  if (Array.isArray(x)) {
    const head = x[0]
    if (typeof head === 'number') return bytes(x)
    const id = node(head == null ? OP_NULLHEAD : intern(String(head)))
    if (typeof x.type === 'string') T.ty[id] = intern(x.type)
    if (typeof x.schemaSid === 'number') T.sid[id] = x.schemaSid
    if (typeof x.sourceLoc === 'number') (T.locations ??= new Map()).set(id, x.sourceLoc)
    if (x.slots !== undefined || x.site !== undefined) (T.calls ??= new Map()).set(id, [x.slots, x.site])
    let prev = NONE
    for (let i = 1; i < x.length; i++) {
      const c = decode(x[i])
      if (prev === NONE) T.a[id] = c; else T.next[prev] = c
      prev = c
    }
    return id
  }
  if (typeof x === 'string') return str(x)
  if (typeof x === 'number') return num(x)
  if (typeof x === 'bigint') { const id = node(OP_BIG); T.imm[id] = T.bigs.length; T.bigs.push(x); return id }
  if (x === null) return node(OP_NULL)
  if (x === undefined) return node(OP_UNDEF)
  if (typeof x === 'boolean') { const id = node(OP_BOOL); T.imm[id] = x ? 1 : 0; return id }
  throw new Error(`tape: cannot decode a ${typeof x} node`)
}

/** Encode a tape subtree back into WAT arrays: a fresh tree, every array sized to
 *  its node (a pushed-up array carries a spare capacity that outweighs the node;
 *  on the flagship, 30 MB for the tree against 81 MB). Nothing on the tape refers
 *  to the tree returned: it is the caller's. */
export function toWat(id) {
  const op = T.op[id]
  if (op === OP_STR) return T.syms[T.sym[id]]
  if (op === OP_NUM) return T.imm[id]
  if (op === OP_BIG) return T.bigs[T.imm[id]]
  if (op === OP_NULL) return null
  if (op === OP_UNDEF) return undefined
  if (op === OP_BOOL) return T.imm[id] !== 0
  if (op === OP_BYTES) return T.blobs[T.imm[id]]
  let n = 1
  for (let c = T.a[id]; c !== NONE; c = T.next[c]) n++
  const out = new Array(n)
  out[0] = op === OP_NULLHEAD ? null : T.syms[op]
  n = 1
  for (let c = T.a[id]; c !== NONE; c = T.next[c]) out[n++] = toWat(c)
  if (T.ty[id] !== 0) out.type = T.syms[T.ty[id]]
  if (T.sid[id] !== NONE) out.schemaSid = T.sid[id]
  if (T.locations?.has(id)) out.sourceLoc = T.locations.get(id)
  const call = T.calls?.get(id)
  if (call) { if (call[0] !== undefined) out.slots = call[0]; if (call[1] !== undefined) out.site = call[1] }
  return out
}

/** Structural check of the subtree at `root`: every link in range, atoms
 *  childless, every node reached once (a tree, not a graph). Returns an
 *  error string or null. Iterative, so a deep body cannot overflow it. */
export function verify(root) {
  const seen = new Uint8Array(T.n)
  const stack = [root]
  while (stack.length) {
    const id = stack.pop()
    if (seen[id]) return `node ${id} reached twice`
    seen[id] = 1
    if (T.op[id] < 0 && T.a[id] !== NONE) return `atom ${id} has children`
    if (T.op[id] >= T.syms.length) return `node ${id} names an unknown op`
    for (let c = T.a[id], k = 0; c !== NONE; c = T.next[c], k++) {
      if (c < 0 || c >= T.n) return `link out of range: ${c}`
      if (k > T.n) return `sibling cycle under node ${id}`
      stack.push(c)
    }
  }
  return null
}

/** Pre-order visit of the subtree at `root`: `fn(id, parent)`; returning
 *  false skips the children. Iterative, one stack of (node, parent) pairs:
 *  a node's sibling goes under its first child, so the subtree comes first. */
export function walk(root, fn) {
  const stack = [root, NONE]
  while (stack.length) {
    const parent = stack.pop(), id = stack.pop()
    const descend = fn(id, parent) !== false
    if (id !== root && T.next[id] !== NONE) stack.push(T.next[id], parent)
    if (descend && T.a[id] !== NONE) stack.push(T.a[id], id)
  }
}
