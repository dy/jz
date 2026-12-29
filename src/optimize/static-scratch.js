// A static typed array the program only indexes by constants is registers.
//
// A numeric library reads a float's words through two views of one buffer
// (`F[0] = x; hi = U[1]`), builds a float from words the same way, or takes a
// value's bytes. When the array is static storage, it and every view of its
// buffer are module constants, and each use of them is an element access at a
// constant index, no other access in the program reaches those bytes: a store
// through any other pointer lands in another object. Then
//   • a load whose every byte the stores before it on its path wrote is those
//     values' bits, shifted and joined (`i32.load A+4` after `f64.store A v` is
//     the high word of v), whatever the widths and types on either side, and
//   • a store no load left in the program reads a byte of goes.
// Whatever a binding's use is besides such an access (an argument, a return, an
// element of another object, an index that is not constant, an export) keeps its
// storage in memory, with the storage of every binding that shares its buffer.
//
// A path forgets what it knows where control arrives from elsewhere (a loop's
// entry, the end of a block a branch leaves, the arms of an `if` joining keep what
// both hold) and at a call to anything that may store to such an array: a function
// that does, or calls one that does, or is not this module's.
import { walkAst } from '../ast.js'
import { PTR, TYPED_ELEM_VIEW_FLAG, decodePtrType, decodePtrAux } from '../../layout.js'
import { findBodyStart, cloneIR } from '../ir.js'
import { accessOf } from './vectorize/access.js'
import { isArr } from './vectorize/node-utils.js'
import { solveEffects } from './effects.js'
import { INDIRECT } from './op-sets.js'
import { constBits } from './address.js'

// op → [bytes, the type of the value stored or loaded, sign-extending]
const STORES = new Map([
  ['f64.store', [8, 'f64']], ['i64.store', [8, 'i64']], ['f32.store', [4, 'f32']], ['i32.store', [4, 'i32']],
  ['i32.store16', [2, 'i32']], ['i32.store8', [1, 'i32']],
  ['i64.store32', [4, 'i64']], ['i64.store16', [2, 'i64']], ['i64.store8', [1, 'i64']],
])
const LOADS = new Map([
  ['f64.load', [8, 'f64', false]], ['i64.load', [8, 'i64', false]], ['f32.load', [4, 'f32', false]], ['i32.load', [4, 'i32', false]],
  ['i32.load16_u', [2, 'i32', false]], ['i32.load16_s', [2, 'i32', true]], ['i32.load8_u', [1, 'i32', false]], ['i32.load8_s', [1, 'i32', true]],
  ['i64.load32_u', [4, 'i64', false]], ['i64.load32_s', [4, 'i64', true]], ['i64.load16_u', [2, 'i64', false]], ['i64.load16_s', [2, 'i64', true]],
  ['i64.load8_u', [1, 'i64', false]], ['i64.load8_s', [1, 'i64', true]],
])
const isAccess = op => typeof op === 'string' && (op.includes('.load') || op.includes('.store'))
const BULK = new Set(['memory.copy', 'memory.fill', 'memory.init'])
const BRANCHES = new Set(['br', 'br_if', 'br_table', 'br_on_null', 'br_on_non_null', 'try_table'])
const MASK64 = ['', '0xFF', '0xFFFF', '0xFFFFFF', '0xFFFFFFFF', '0xFFFFFFFFFF', '0xFFFFFFFFFFFF', '0xFFFFFFFFFFFFFF']
const MASK32 = [0, 0xFF, 0xFFFF, 0xFFFFFF]
const HEADER = 16

/** The address of static typed storage a constant box names; -1 for any other value. */
const staticTypedAddr = (init, bytes) => {
  if (!isArr(init) || init[0] !== 'i32.wrap_i64' || !isArr(init[1]) || init[1][0] !== 'i64.reinterpret_f64') return -1
  const c = init[1][1]
  if (!isArr(c) || c[0] !== 'f64.const' || typeof c[1] !== 'string' || !c[1].startsWith('nan:0x')) return -1
  const hex = c[1].slice(6).padStart(16, '0')
  const hi = parseInt(hex.slice(0, 8), 16), addr = parseInt(hex.slice(8), 16)
  if (decodePtrType(hi) !== PTR.TYPED || (decodePtrAux(hi) & TYPED_ELEM_VIEW_FLAG)) return -1
  return addr >= HEADER && addr <= bytes.length ? addr : -1
}
const i32At = (bytes, at) => bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)

/** The bindings the program exports, of its exports (ctx.funcs.exports: a name, or `true` for itself). */
const exportedNames = (exports) => {
  const out = new Set()
  if (exports) for (const name in exports) {
    const v = exports[name]
    out.add(v === true ? name : v)
  }
  return out
}

/** The module constants that hold static typed storage or share one's address:
 *  name → { addr, root, len }, from the single assignment each has in `__start`. */
const staticBindings = (funcs, start, { staticData, shared, exports, globals, globalTypes, consts, userGlobals }) => {
  const found = new Map()
  const bytes = staticData?.()
  if (!bytes?.length || shared) return found
  const writes = new Map()
  for (const fn of funcs) walkAst(fn, { enter: n => {
    if (n[0] === 'global.set' && typeof n[1] === 'string') writes.set(n[1], (writes.get(n[1]) || 0) + 1)
  } })
  const exported = exportedNames(exports)
  for (let i = findBodyStart(start); i < start.length; i++) {
    const s = start[i]
    if (!isArr(s) || s[0] !== 'global.set' || typeof s[1] !== 'string' || writes.get(s[1]) !== 1) continue
    const name = s[1].slice(1), g = globals.get(name)
    if (!g || g.export || exported.has(name) || (globalTypes.get(name) ?? g.type) !== 'i32') continue
    if (!consts?.has(name) || !userGlobals?.has(name)) continue
    const from = isArr(s[2]) && s[2][0] === 'global.get' ? found.get(s[2][1]) : null
    if (from) { found.set(s[1], { addr: from.addr, root: from.root, len: from.len, init: s }); continue }
    const addr = staticTypedAddr(s[2], bytes)
    if (addr < 0) continue
    const len = i32At(bytes, addr - 8)
    if (len > 0 && len === i32At(bytes, addr - 4) && addr + len <= bytes.length)
      found.set(s[1], { addr, root: s[1], len, init: s })
  }
  return found
}

/**
 * A binding of static typed storage is no root of the compaction (module/core/compact.js
 * `__gc_roots`): the storage lies below the static data's end, where nothing moves and no walk
 * reads, and a typed array holds no pointers, so its root line forwards the address to itself
 * and marks nothing. Dropped, the line no longer writes the binding, whose one write is again
 * its declaration (`scalarizeStaticScratch` below, hoistConstGlobalInits). `funcs` is every
 * function of the module, `__start` included. Facts: the static data's bytes
 * (`staticData`, joined on the first ask), the program's exports and the module's
 * global declarations (`globals`).
 */
export function dropStaticRoots(funcs, { staticData = null, exports = null, globals = null } = {}) {
  const roots = funcs.find(f => isArr(f) && f[0] === 'func' && f[1] === '$__gc_roots')
  const start = funcs.find(f => isArr(f) && f[0] === 'func' && f[1] === '$__start')
  const bytes = roots && start ? staticData?.() : null
  if (!bytes?.length) return
  // A root line: `(if (local.get $fwd) (then (global.set $g …)) (else …))`.
  const rooted = s => {
    const then = isArr(s) && s[0] === 'if' ? s.find(c => isArr(c) && c[0] === 'then') : null
    return then?.length === 2 && isArr(then[1]) && then[1][0] === 'global.set' && typeof then[1][1] === 'string' ? then[1][1] : null
  }
  const writes = new Map()
  for (const fn of funcs) if (fn !== roots) walkAst(fn, { enter: n => {
    if (n[0] === 'global.set' && typeof n[1] === 'string') writes.set(n[1], (writes.get(n[1]) || 0) + 1)
  } })
  const exported = exportedNames(exports)
  const statics = new Set()
  for (let i = findBodyStart(start); i < start.length; i++) {
    const s = start[i]
    if (!isArr(s) || s[0] !== 'global.set' || typeof s[1] !== 'string' || writes.get(s[1]) !== 1) continue
    const name = s[1].slice(1), g = globals.get(name)
    if (!g || g.export || exported.has(name)) continue
    if (isArr(s[2]) && s[2][0] === 'global.get' ? statics.has(s[2][1]) : staticTypedAddr(s[2], bytes) >= 0) statics.add(s[1])
  }
  if (!statics.size) return
  for (let i = roots.length - 1; i >= findBodyStart(roots); i--) if (statics.has(rooted(roots[i]))) roots.splice(i, 1)
}

/** The address of a static plain array of Numbers a constant box names: its slots hold no
 *  box (a Number, or the canonical NaN), so none points anywhere; -1 for any other value. */
const staticNumberArrayAddr = (init, bytes) => {
  if (!isArr(init) || init[0] !== 'f64.const' || typeof init[1] !== 'string' || !init[1].startsWith('nan:0x')) return -1
  const hex = init[1].slice(6).padStart(16, '0')
  const hi = parseInt(hex.slice(0, 8), 16), addr = parseInt(hex.slice(8), 16)
  if (decodePtrType(hi) !== PTR.ARRAY || addr < HEADER || addr % 8) return -1
  const len = i32At(bytes, addr - 8)
  if (len < 0 || len !== i32At(bytes, addr - 4) || addr + len * 8 > bytes.length) return -1
  for (let at = addr; at < addr + len * 8; at += 8) {
    const hiw = i32At(bytes, at + 4) >>> 0
    if ((hiw & 0x7FF00000) === 0x7FF00000 && ((hiw & 0xFFFFF) || i32At(bytes, at)) && !(hiw === 0x7FF80000 && i32At(bytes, at) === 0)) return -1
  }
  return addr
}
const LOAD = (op) => typeof op === 'string' && LOADS.has(op)

/**
 * A binding of a static plain array of Numbers that the program only indexes is the
 * array's address. Its storage lies below the static data's end, where nothing moves;
 * where every read of the binding is the address of a load (`f64.load (i32.add (wrap
 * (reinterpret (global.get $BP))) k)`, an element or the header), nothing stores to the
 * array, grows it or hands it on, and no other word names it (the box occurs once in
 * the code, at the binding's one write in `__start`, and in no word of the data), its
 * bytes are the data's for the module's life and its slots hold no pointer. Then each
 * read is the constant address, and the write and the root line (module/core/compact.js
 * `__gc_roots`, which forwards the address to itself and marks nothing) go. The read it
 * saves: the box's reinterpret and wrap, and the global behind them, on every access.
 * `funcs` is every function of the module, `__start` included. Facts: the static data's
 * bytes (`staticData`), the program's exports and the module's global declarations.
 */
export function foldStaticArrays(funcs, { staticData = null, exports = null, globals = null } = {}) {
  const start = funcs.find(f => isArr(f) && f[0] === 'func' && f[1] === '$__start')
  const bytes = start ? staticData?.() : null
  if (!bytes?.length) return
  const roots = funcs.find(f => isArr(f) && f[0] === 'func' && f[1] === '$__gc_roots')
  const writes = new Map()
  for (const fn of funcs) walkAst(fn, { enter: n => {
    if (n[0] === 'global.set' && typeof n[1] === 'string') writes.set(n[1], (writes.get(n[1]) || 0) + 1)
  } })
  // a root line, `(if (local.get $fwd) (then (global.set $g …)) (else …))`, writes its binding once more
  const lineOf = new Map()
  if (roots) for (let i = findBodyStart(roots); i < roots.length; i++) {
    const s = roots[i], then = isArr(s) && s[0] === 'if' ? s.find(c => isArr(c) && c[0] === 'then') : null
    const w = then?.length === 2 && isArr(then[1]) && then[1][0] === 'global.set' ? then[1][1] : null
    if (typeof w === 'string') { lineOf.set(w, s); writes.set(w, writes.get(w) - 1) }
  }
  const exported = exportedNames(exports)
  const found = new Map()   // $name → { addr, init, bits }
  for (let i = findBodyStart(start); i < start.length; i++) {
    const s = start[i]
    if (!isArr(s) || s[0] !== 'global.set' || typeof s[1] !== 'string' || writes.get(s[1]) !== 1) continue
    const name = s[1].slice(1), g = globals?.get(name)
    if (!g || g.export || exported.has(name)) continue
    const addr = staticNumberArrayAddr(s[2], bytes)
    if (addr >= 0) found.set(s[1], { addr, init: s, bits: s[2][1] })
  }
  if (!found.size) return
  const lines = new Set()
  for (const name of found.keys()) if (lineOf.has(name)) lines.add(lineOf.get(name))
  // Each read the address of a load; the box nowhere but at the write.
  const boxes = new Map([...found].map(([name, b]) => [b.bits, name]))
  const reads = []
  for (const fn of funcs) {
    // the reads of each local, with their parents, how often each is written, and the parameters
    let indexed = false
    const gets = new Map(), sets = new Map()
    const index = (n, parent, grand) => {
      if (!isArr(n)) return
      const op = n[0]
      if (op === 'local.get' && typeof n[1] === 'string') { let l = gets.get(n[1]); if (!l) gets.set(n[1], l = []); l.push([n, parent, grand]) }
      else if ((op === 'local.set' || op === 'local.tee' || op === 'param') && typeof n[1] === 'string') sets.set(n[1], (sets.get(n[1]) || 0) + (op === 'param' ? 2 : 1))
      for (let i = 1; i < n.length; i++) index(n[i], n, parent)
    }
    // An address: a load's, an operand of the i32.add (the minuend of the i32.sub) that is
    // one, or (`up3` given) the value of a local written there alone whose every read is one.
    const address = (x, up, up2, up3) => {
      if (!isArr(up)) return false
      if (LOAD(up[0])) return up[up.length - 1] === x
      if (up[0] === 'i32.add' || (up[0] === 'i32.sub' && up[1] === x)) return isArr(up2) && LOAD(up2[0]) && up2[up2.length - 1] === up
      if (up3 === undefined || (up[0] !== 'local.tee' && up[0] !== 'local.set')) return false
      if (!indexed) { index(fn, null, null); indexed = true }
      if (sets.get(up[1]) !== 1) return false
      for (const [g, p, q] of gets.get(up[1]) || []) if (!address(g, p, q)) return false
      return up[0] === 'local.set' || address(up, up2, up3)
    }
    // The word a box's read keeps: `wrap(reinterpret(G))`, or the same through `and 0xFFFFFFFF`.
    const path = []
    const visit = (n) => {
      if (!isArr(n)) return
      if (fn === roots && path.length === 1 && lines.has(n)) return
      if (n[0] === 'global.get' && found.has(n[1])) {
        const reint = path[path.length - 1], mask = path[path.length - 2]
        const masked = isArr(mask) && mask[0] === 'i64.and' && mask[1] === reint && constBits(mask[2]) === 0xFFFFFFFFn
        const at = path.length - (masked ? 3 : 2), wrap = path[at]
        const ok = isArr(reint) && reint[0] === 'i64.reinterpret_f64' && isArr(wrap) && wrap[0] === 'i32.wrap_i64' && wrap[1] === (masked ? mask : reint) &&
          address(wrap, path[at - 1], path[at - 2], path[at - 3] ?? null)
        if (ok) reads.push({ name: n[1], up: path[at - 1], wrap })
        else found.delete(n[1])
        return
      }
      if (n[0] === 'f64.const' && boxes.has(n[1])) { const name = boxes.get(n[1]); if (found.get(name)?.init[2] !== n) found.delete(name) }
      path.push(n)
      for (let i = 1; i < n.length; i++) visit(n[i])
      path.pop()
    }
    visit(fn)
  }
  // (an i64 constant of the same bits names it too, and so does a word of the data)
  for (const [name, b] of found) {
    const hex = b.bits.slice(6).padStart(16, '0'), want = BigInt('0x' + hex)
    const lo = parseInt(hex.slice(8), 16) | 0, hi = parseInt(hex.slice(0, 8), 16) | 0
    let named = false
    for (const fn of funcs) walkAst(fn, { enter: n => { if (n[0] === 'i64.const' && constBits(n) === want) named = true } })
    for (let at = 0; !named && at + 8 <= bytes.length; at += 4) if (i32At(bytes, at) === lo && i32At(bytes, at + 4) === hi) named = true
    if (named) found.delete(name)
  }
  if (!found.size) return
  for (const { name, up, wrap } of reads) {
    const b = found.get(name)
    if (!b) continue
    const at = up.indexOf(wrap)
    up[at] = ['i32.const', b.addr]
  }
  for (const [name, b] of found) {
    start.splice(start.indexOf(b.init), 1)
    const line = lineOf.get(name)
    if (line) roots.splice(roots.indexOf(line), 1)
  }
}

/** A memory access based on one of `bindings`: its bytes, or why it is none of ours. */
const privateAccess = (n, bindings) => {
  if (!isAccess(n[0])) return null
  const a = accessOf(n)
  const b = isArr(a.base) && a.base[0] === 'global.get' ? bindings.get(a.base[1]) : null
  if (!b) return null
  const store = STORES.get(n[0]), kind = store || LOADS.get(n[0])
  // A width this pass does not read (a vector, an atomic), or bytes outside the
  // array: a header read is no element, anything else is not ours to reason about.
  const header = !store && a.off >= -HEADER && kind && a.off + kind[0] <= 0
  const ok = kind && (header || (a.off >= 0 && a.off + kind[0] <= b.len))
  return { root: b.root, ok, header, store: !!store, at: b.addr + a.off, size: kind?.[0] ?? 0, type: kind?.[1], signed: kind?.[2] === true, val: a.val }
}

/** Every access based on a binding (`onAccess`), and every other read of one (`onStray`).
 *  An access's address holds its binding and constants; its value is any expression. */
const scan = (root, bindings, onAccess, onStray) => {
  const visit = (n, parent, idx) => {
    if (!isArr(n)) return
    if (n[0] === 'global.get') { if (onStray && bindings.has(n[1])) onStray(n, parent); return }
    const a = privateAccess(n, bindings)
    if (!a) { for (let i = 1; i < n.length; i++) visit(n[i], n, i); return }
    onAccess(a, n, parent, idx)
    if (a.val) visit(a.val, n, n.indexOf(a.val))
  }
  visit(root, null, -1)
}

/**
 * Forward stores to loads and drop unread stores in the static typed arrays only
 * constant-index accesses reach. `funcs` is every function of the module, `__start` included.
 * Facts: dropStaticRoots', whether the memory is shared, and of the module's
 * bindings their wasm types, the constants and the program's own (`userGlobals`).
 */
export function scalarizeStaticScratch(funcs, facts) {
  const start = funcs.find(f => isArr(f) && f[0] === 'func' && f[1] === '$__start')
  if (!start) return
  const bindings = staticBindings(funcs, start, facts)
  if (!bindings.size) return
  const inits = new Set([...bindings.values()].map(b => b.init))

  // Every read of a binding is the base of an access of known bytes, or its root is open.
  const open = new Set(), users = new Set()
  for (const fn of funcs) scan(fn, bindings,
    a => { if (!a.ok) open.add(a.root); else if (!a.header) users.add(fn) },
    (n, parent) => { if (!(inits.has(parent) && parent[2] === n)) open.add(bindings.get(n[1]).root) })
  for (const [name, b] of bindings) if (open.has(b.root)) bindings.delete(name)
  if (!bindings.size) return

  // The functions a call to which may store to such an array: one that stores to one or
  // copies or fills memory, or calls one (optimize/effects.js, which closes it over the calls).
  const fx = solveEffects(funcs, { callsNothing: facts.callsNothing, mark: fn => {
    let writes = false
    walkAst(fn, { enter: n => { if (BULK.has(n[0])) writes = true } })
    scan(fn, bindings, a => { if (a.store) writes = true })
    return writes
  } })

  for (const fn of funcs) if (users.has(fn)) forwardIn(fn, bindings, name => fx.marked(name))

  // The bytes a load still reads; a store to none of them goes.
  const read = new Set(), written = []
  for (const fn of funcs) scan(fn, bindings, (a, n, parent) => {
    if (a.header) return
    if (a.store) written.push({ a, n, parent })
    else for (let k = 0; k < a.size; k++) read.add(a.at + k)
  })
  for (const { a, n, parent } of written) {
    let live = false
    for (let k = 0; k < a.size && !live; k++) live = read.has(a.at + k)
    if (live || !isArr(parent)) continue
    const v = a.val
    const rest = v[0] === 'local.tee' ? ['local.set', v[1], v[2]]
      : v[0] === 'local.get' || v[0].endsWith('.const') ? ['nop'] : ['drop', v]
    for (let i = 1; i < parent.length; i++) if (parent[i] === n) parent[i] = rest
  }
}

// One function, in evaluation order. `known` maps a byte's address to the store that
// last wrote it on this path and which of the value's bytes it holds.
const forwardIn = (fn, bindings, mayStore) => {
  const bodyStart = findBodyStart(fn)
  // A node the tree holds twice runs in two places: nothing inside it is replaced.
  const seen = new Set(), shared = new Set(), leaves = new Set()
  walkAst(fn, { enter: n => { if (seen.has(n)) shared.add(n); else seen.add(n) },
    exit: n => { if (BRANCHES.has(n[0])) leaves.add(n); else for (let i = 1; i < n.length; i++) if (leaves.has(n[i])) { leaves.add(n); break } } })
  let locals = 0
  for (let i = 2; i < bodyStart; i++) if (isArr(fn[i]) && fn[i][0] === 'local' && typeof fn[i][1] === 'string' && fn[i][1].startsWith('$__sw')) locals++
  const decls = []
  // The value a store wrote, read again: a constant, or the local its store now sets.
  const ref = (e) => {
    if (e.lit) return cloneIR(e.lit)
    if (!e.local) {
      e.local = `$__sw${locals++}`
      decls.push(['local', e.local, e.type])
      e.node[e.vi] = ['local.tee', e.local, e.node[e.vi]]
    }
    return ['local.get', e.local]
  }
  const bits = (w, e) => {
    const v = ref(e)
    if (w === 'i32') return e.type === 'f32' ? ['i32.reinterpret_f32', v] : v
    return e.type === 'f64' ? ['i64.reinterpret_f64', v] : e.type === 'i64' ? v
      : ['i64.extend_i32_u', e.type === 'f32' ? ['i32.reinterpret_f32', v] : v]
  }
  const wide = e => e.type === 'f64' || e.type === 'i64'
  const compose = (a, runs) => {
    const r0 = runs[0]
    if (runs.length === 1 && !r0.k && r0.len === a.size && r0.e.type === a.type && r0.len === (wide(r0.e) ? 8 : 4) && !a.signed)
      return ref(r0.e)
    const w = a.size === 8 || runs.some(r => wide(r.e)) ? 'i64' : 'i32'
    let all = null
    for (const r of runs) {
      let x = bits(w, r.e)
      if (r.k) x = [`${w}.shr_u`, x, [`${w}.const`, r.k * 8]]
      if (r.k + r.len < (wide(r.e) ? 8 : 4)) x = [`${w}.and`, x, [`${w}.const`, w === 'i64' ? MASK64[r.len] : MASK32[r.len]]]
      if (r.d) x = [`${w}.shl`, x, [`${w}.const`, r.d * 8]]
      all = all ? [`${w}.or`, all, x] : x
    }
    if (a.type === 'f64') return ['f64.reinterpret_i64', all]
    const narrow = w === 'i64' && a.size <= 4 ? ['i32.wrap_i64', all] : all
    if (a.type === 'f32') return ['f32.reinterpret_i32', narrow]
    if (a.type === 'i32') {
      const s = 32 - a.size * 8
      return a.signed && s ? ['i32.shr_s', ['i32.shl', narrow, ['i32.const', s]], ['i32.const', s]] : narrow
    }
    // An i64 result from fewer than eight bytes.
    if (a.size === 8) return all
    if (w === 'i32') return [a.signed ? 'i64.extend_i32_s' : 'i64.extend_i32_u',
      a.signed && a.size < 4 ? ['i32.shr_s', ['i32.shl', all, ['i32.const', 32 - a.size * 8]], ['i32.const', 32 - a.size * 8]] : all]
    const s = 64 - a.size * 8
    return a.signed ? ['i64.shr_s', ['i64.shl', all, ['i64.const', s]], ['i64.const', s]] : all
  }

  let known = new Map()
  const meet = (x, y) => {
    const out = new Map()
    for (const [at, p] of x) { const q = y.get(at); if (q && q.e === p.e && q.k === p.k) out.set(at, p) }
    return out
  }
  const run = (n, parent, idx, frozen) => {
    if (!isArr(n)) return
    const op = n[0]
    if (shared.has(n)) frozen = true
    if (op === 'loop') {
      known = new Map()
      for (let i = 1; i < n.length; i++) run(n[i], n, i, frozen)
      return
    }
    if (op === 'block' || op === 'try_table') {
      for (let i = 1; i < n.length; i++) run(n[i], n, i, frozen)
      if (leaves.has(n)) known = new Map()
      return
    }
    if (op === 'if') {
      let arms = null
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!isArr(c) || (c[0] !== 'then' && c[0] !== 'else')) { run(c, n, i, frozen); continue }
        const before = arms ? arms.before : known
        known = new Map(before)
        for (let j = 1; j < c.length; j++) run(c[j], c, j, frozen)
        arms = { before, ends: arms ? meet(arms.ends, known) : known, n: (arms?.n ?? 0) + 1 }
      }
      if (arms) known = arms.n > 1 ? arms.ends : meet(arms.ends, arms.before)
      return
    }
    for (let i = 1; i < n.length; i++) run(n[i], n, i, frozen)
    if (op === 'call' || op === 'return_call') { if (typeof n[1] !== 'string' || mayStore(n[1])) known = new Map(); return }
    if (INDIRECT.has(op) || BULK.has(op)) { known = new Map(); return }
    const a = privateAccess(n, bindings)
    if (!a || a.header) return
    if (a.store) {
      const vi = n.indexOf(a.val)
      const e = { node: n, vi, type: a.type, local: null, lit: isArr(a.val) && a.val[0] === `${a.type}.const` ? a.val : null }
      for (let k = 0; k < a.size; k++) known.set(a.at + k, { e, k })
      return
    }
    if (frozen || !isArr(parent)) return
    const runs = []
    for (let d = 0; d < a.size; d++) {
      const p = known.get(a.at + d)
      if (!p) return
      const last = runs[runs.length - 1]
      if (last && last.e === p.e && last.k + last.len === p.k) last.len++
      else runs.push({ e: p.e, k: p.k, len: 1, d })
    }
    parent[idx] = compose(a, runs)
  }
  for (let i = bodyStart; i < fn.length; i++) run(fn[i], fn, i, false)
  if (decls.length) fn.splice(bodyStart, 0, ...decls)
}
