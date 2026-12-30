import { cloneNode, walkAst } from '../../ast.js'
import { wordOf } from '../address.js'
import { _offsetLocalStride, constNum, isI32Const, matchLaneAddr } from './addr-model.js'
import { isArr } from './node-utils.js'

// ---- memory.copy / memory.fill loop idioms ---------------------------------

// Register arithmetic over locals the loop never writes: one value every iteration.
// A copy or fill body sets no global, so a global reads the same throughout.
const INV_OPS = new Set(['i32.add', 'i32.sub', 'i32.mul', 'i32.shl', 'i32.and', 'i32.or'])
const invariant = (n, written) => isArr(n) && (n[0] === 'i32.const' || n[0] === 'global.get' && typeof n[1] === 'string'
  || n[0] === 'local.get' && typeof n[1] === 'string' && !written.has(n[1])
  || INV_OPS.has(n[0]) && n.length === 3 && invariant(n[1], written) && invariant(n[2], written))

/**
 * An address as one lane term, the IV or `IV << K`, plus loop-invariant terms:
 * an index an invariant offsets (`buf[start + k]`, `(i32.shl (i32.add start k) 3)`)
 * scales into a term of its own, `start << 3`, as the IV's term does (modulo 2^32
 * both ways). null where the IV is absent, appears twice, or is scaled otherwise.
 */
function splitLane(a, iv, written) {
  if (!isArr(a)) return null
  if (a[0] === 'local.get' && a[1] === iv) return { strideLog2: 0, terms: [] }
  if (a[0] === 'i32.shl' && a.length === 3) {
    const k = constNum(a[2])
    const d = k != null && k >= 0 && k <= 3 ? splitLane(a[1], iv, written) : null
    return d && d.strideLog2 === 0 ? { strideLog2: k, terms: d.terms.map(t => ['i32.shl', t, ['i32.const', k]]) } : null
  }
  if (a[0] === 'i32.add' && a.length === 3)
    for (const [x, y] of [[a[1], a[2]], [a[2], a[1]]]) {
      if (!invariant(y, written)) continue
      const d = splitLane(x, iv, written)
      if (d) return { strideLog2: d.strideLog2, terms: [...d.terms, y] }
    }
  return null
}

// Same-width store←load pairs (byte-window moves) and their element stride.
// Sign-variant narrow loads are interchangeable for a MOVE: load8_u/load8_s
// then store8 write the same byte back.
const MEMOP_STORES = {
  'f64.store':   { k: 3, loads: new Set(['f64.load']) },
  'i64.store':   { k: 3, loads: new Set(['i64.load']) },
  'f32.store':   { k: 2, loads: new Set(['f32.load']) },
  'i32.store':   { k: 2, loads: new Set(['i32.load']) },
  'i32.store16': { k: 1, loads: new Set(['i32.load16_u', 'i32.load16_s']) },
  'i32.store8':  { k: 0, loads: new Set(['i32.load8_u', 'i32.load8_s']) },
}

// The one byte a stored constant is made of, null where its bytes differ: 0 of any type (−0.0
// has a sign bit), a word of which the store takes the lowest `bytes`.
const byteOf = (n, bytes) => {
  if (n.length !== 2 || !n[0].endsWith('.const')) return null
  if (n[1] === 0 && !Object.is(n[1], -0)) return 0
  const w = wordOf(n)
  return w != null && (Math.imul(w & 255, 0x01010101) ^ w) << 32 - 8 * bytes === 0 ? w & 255 : null
}

// The elements, and the bytes where the loop lifts to lanes (a byte array's filled ones apart), a bulk move pays from.
const BULK_TRIPS = 24, BULK_BYTES = 512, FILL_BYTES = 256

/**
 * Replace whole copy/fill loops with the engine's bulk-memory ops:
 *
 *   for (i < N) a[i] = b[i]   →  memory.copy (overlap-guarded)
 *   for (i < N) a[i] = C      →  memory.fill B    (C's bytes all B: 0 of any type, -1, a byte's own)
 *
 * and the same loops counting down to a low end L, inclusive (`i >= L; i--`), or to an end one off
 * a local (`i <= n`, `i > k`: scaffold.js stripScaffold), where the end is the loop's own exit: by the
 * local's range, or by a test of it ahead of the move (`fits`), the loop as written where it fails.
 *
 * V8 lowers memory.copy/fill to a call of memmove/memset: some 7 ns to enter on x64 and
 * 3 on an Apple M4, and then the most bytes a core moves. A run of a few elements is over sooner than
 * the call begins (4 doubles copied by the loop as written in 0.3 of its time, 16 in 0.7,
 * 32 in 1.3; lanes even with it at 512 bytes: bench/_loops/moves.mjs, five x64 processors and
 * the M4), so a run shorter than `BULK_TRIPS`, or than `BULK_BYTES` where the loop lifts to
 * lanes, is left to those (`emit`'s `least`): asked where it runs, but of a count known here (`took`).
 *
 * Exactness:
 *  - COPY moves the same byte window the scalar loop wrote (same-width
 *    store←load pairs only — see MEMOP_STORES; f64 load/store round-trips are
 *    bit-exact per spec, so NaN payloads survive). memory.copy is memmove
 *    (as-if-buffered); the FORWARD loop differs from that exactly when the
 *    destination starts strictly inside the source window (dst reads bytes an
 *    earlier iteration already overwrote), so that case keeps the original
 *    loop behind a two-compare runtime guard — every other layout (disjoint,
 *    dst ≤ src, same array) is bit-identical. A loop counting down differs from
 *    it where the source starts strictly inside the destination's window (an
 *    insertion's shift up, `a[j] = a[j - 1]` down, is memmove; a shift down is not).
 *  - FILL takes a constant every byte of which, as stored, is one (`byteOf`):
 *    a table emptied with 0 or -1 whatever its element, a byte array with any.
 *  - The induction variable ends at `bound` exactly as the loop would leave
 *    it (one below the low end counting down); a zero-trip range (i ≥ bound,
 *    i < L) leaves everything untouched.
 *  - In-bounds for the same reason the lane vectorizer's wide loads are: the
 *    moved window is exactly the byte range the scalar iterations touch.
 *
 * Returns the lift of the loop `bl`, or null: { emit, took }. `took(n, lanes)`: the fewest elements a run
 * must have to be one move, of a loop of `n` (null: not known) that lifts to lanes besides or not: 0 for
 * every run, null for none. `emit(least, rest)`: the lift, `rest` in the place of the loop as written.
 */
export function tryMemCopyFill(bl, fnLocals, freshIdRef) {
  // (the copy replaces the loop where its window is apart: the bound it reads is the loop's
  // own exit, not a strips' end short of it, scaffold.js stripScaffold `exact`, or is tested to be, `fits`)
  if (!bl || bl.preamble.length || bl.exact === false && !bl.fits) return null   // no-preamble policy (was allowPreamble:false)
  const { loopNode, incVar, bound } = bl
  // Shape: [loop, $l, boundExit, (set,)? store, inc, br] — 1- or 2-statement body.
  if (loopNode.length !== 6 && loopNode.length !== 7) return null
  // Bound: const or an invariant local that is not the IV itself.
  if (!(isI32Const(bound) || (isArr(bound) && bound[0] === 'local.get' && typeof bound[1] === 'string' && bound[1] !== incVar))) return null

  // Body shapes (emit produces the two-statement form with a temp + shared
  // offset tee; fold/propagate sometimes collapse it to the bare store):
  //   1-stmt:  (T.store DADDR  CONST | (T.load SADDR))
  //   2-stmt:  (local.set $t (T.load SADDR)) (T.store DADDR (local.get $t))
  // Either access may carry a folded `offset=N` memarg (`out[5 + k]` emits
  // `(i32.store8 offset=5 (i32.add out k) …)`).
  const addrLocals = new Map(), offsetTees = new Map(), addrTees = new Map()
  const written = new Set([incVar])
  walkAst(loopNode, { enter: n => { if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') written.add(n[1]) } })
  // A lane address as the bytes it starts at before the loop's first move: the
  // invariant terms it adds (`terms`), the memarg (`off`), and IV << strideLog2.
  // A whole address teed by the load is the store's too where the store reads it
  // back (`a[3 + i] = a[1 + i]`: one `a + i`, two memargs); only in the 2-stmt
  // form, where the load's statement runs before the store evaluates its address.
  const laneAddr = (a, off) => {
    const m = matchLaneAddr(a, incVar, addrLocals, offsetTees)
    if (m && isArr(m.base) && m.base[0] === 'local.get' && typeof m.base[1] === 'string' && !written.has(m.base[1]) && fnLocals.get(m.base[1]) === 'i32') {
      if (m.offsetTeeName) offsetTees.set(m.offsetTeeName, m.strideLog2)
      if (m.teeName) {
        addrTees.set(m.teeName, m.base)
        if (tempName != null) addrLocals.set(m.teeName, { strideLog2: m.strideLog2, base: m.base })
      }
      return { strideLog2: m.strideLog2, terms: [m.base], off }
    }
    const d = splitLane(a, incVar, written)
    return d && { ...d, off }
  }
  const memOp = (n) => typeof n[1] === 'string' && n[1].startsWith('offset=')
    ? { off: +n[1].slice(7), addr: n[2], rest: n.slice(3) } : { off: 0, addr: n[1], rest: n.slice(2) }
  let storeStmt, valNode, tempName = null
  if (loopNode.length === 6) {
    storeStmt = loopNode[3]
    if (!isArr(storeStmt) || memOp(storeStmt).rest.length !== 1) return null
    valNode = memOp(storeStmt).rest[0]
  } else {
    const s1 = loopNode[3]
    storeStmt = loopNode[4]
    if (!isArr(s1) || s1[0] !== 'local.set' || s1.length !== 3 || typeof s1[1] !== 'string') return null
    if (!isArr(storeStmt) || memOp(storeStmt).rest.length !== 1) return null
    const v = memOp(storeStmt).rest[0]
    if (!(isArr(v) && v[0] === 'local.get' && v[1] === s1[1])) return null
    tempName = s1[1]
    if (tempName === incVar) return null
    valNode = s1[2]
  }
  const entry = MEMOP_STORES[storeStmt[0]]
  if (!entry) return null

  // Classify VALUE first (the load side carries the offset tee in the 2-stmt form).
  if (!isArr(valNode)) return null
  const fillByte = byteOf(valNode, 1 << entry.k)
  let srcM = null
  if (fillByte == null) {
    if (!entry.loads.has(valNode[0]) || memOp(valNode).rest.length !== 0) return null
    const ld = memOp(valNode)
    srcM = laneAddr(ld.addr, ld.off)
    if (!srcM || srcM.strideLog2 !== entry.k) return null
  }

  const st = memOp(storeStmt)
  const dstM = laneAddr(st.addr, st.off)
  if (!dstM || dstM.strideLog2 !== entry.k) return null
  // Soundness for any shared offset tee resolved via `(local.get $T)` (see _offsetLocalStride).
  for (const [name, k] of offsetTees) {
    if (_offsetLocalStride([loopNode[3], storeStmt], name, incVar) !== k) return null
  }

  const id = freshIdRef.next++
  const lenB = `$__mc${id}_len`, dstA = `$__mc${id}_dst`
  const newLocalDecls = [['local', lenB, 'i32'], ['local', dstA, 'i32']]
  const shl = (x) => entry.k === 0 ? x : ['i32.shl', x, ['i32.const', entry.k]]
  const boundC = () => cloneNode(bound)
  // (counting down, the window's lowest element is the low end's and its last moved the same)
  const down = bl.dir === -1
  const first = () => down ? boundC() : ['local.get', incVar]
  // The window's first byte at IV = 0. The memarg joins the i32 sum: the scalar
  // accesses are in bounds (a raw store or load the emitter left unguarded was
  // proven so), so base + offset stays below the memory's size and never wraps.
  const startOf = (m) => [...m.terms.map(cloneNode), ...(m.off ? [['i32.const', m.off]] : [])]
    .reduce((a, b) => ['i32.add', a, b], ['i32.const', 0])
  const at = (m, off) => ['i32.add', startOf(m), off]
  const setup = [
    ['local.set', lenB, shl(down ? ['i32.add', ['i32.sub', ['local.get', incVar], boundC()], ['i32.const', 1]] : ['i32.sub', boundC(), ['local.get', incVar]])],
    ['local.set', dstA, at(dstM, shl(first()))],
  ]
  // Exact loop-exit state: i ends at bound; a matched offset tee holds the
  // LAST iteration's offset; the value temp holds the last element moved.
  const finish = [['local.set', incVar, down ? ['i32.sub', boundC(), ['i32.const', 1]] : boundC()]]
  const lastOff = () => shl(down ? boundC() : ['i32.sub', boundC(), ['i32.const', 1]])
  for (const name of offsetTees.keys()) finish.push(['local.set', name, lastOff()])
  for (const [name, base] of addrTees) finish.push(['local.set', name, ['i32.add', cloneNode(base), lastOff()]])
  if (tempName != null && srcM) finish.push(['local.set', tempName, [valNode[0], at(srcM, lastOff())]])
  if (tempName != null && srcM == null) finish.push(['local.set', tempName, cloneNode(valNode)])

  // the move, and for a copy the test that its windows are apart
  let bulk, apart = null
  if (srcM == null) {
    bulk = [['memory.fill', ['local.get', dstA], ['i32.const', fillByte], ['local.get', lenB]], ...finish]
  } else {
    const srcA = `$__mc${id}_src`
    newLocalDecls.push(['local', srcA, 'i32'])
    setup.push(['local.set', srcA, at(srcM, shl(first()))])
    // Forward-loop ≡ memmove unless dst starts strictly inside (src, src+len); the loop
    // counting down unless src starts strictly inside (dst, dst+len).
    const [p, q] = down ? [srcA, dstA] : [dstA, srcA]
    apart = ['i32.or',
      ['i32.le_u', ['local.get', p], ['local.get', q]],
      ['i32.ge_u', ['local.get', p], ['i32.add', ['local.get', q], ['local.get', lenB]]]]
    bulk = [['memory.copy', ['local.get', dstA], ['local.get', srcA], ['local.get', lenB]], ...finish]
  }

  // (a loop that leaves on `i <u bound` runs nothing from a negative i: neither does the copy)
  const reached = down ? ['i32.ge_s', ['local.get', incVar], boundC()] : ['i32.lt_s', ['local.get', incVar], boundC()]
  const entered = !down && bl.exit.op === 'i32.lt_u' ? ['i32.and', ['i32.ge_s', ['local.get', incVar], ['i32.const', 0]], reached] : reached
  const took = (n, lanes) => {
    const least = lanes ? (srcM == null && entry.k === 0 ? FILL_BYTES : BULK_BYTES) >> entry.k : BULK_TRIPS
    return n == null ? least : n >= least ? 0 : null
  }
  const emit = (least, rest = bl.blockNode) => {
    // An end that is the loop's own exit only where its local fits (`fits`), a run too short to pay the call: the
    // loop as written where either is so, and where the windows meet, the one loop for all (the chooser weighs a
    // lift by the loops it adds).
    if (bl.exact === false || least) {
      const out = `$__mc${id}_out`, slow = `$__mc${id}_slow`
      const left = down ? ['i32.sub', ['local.get', incVar], boundC()] : ['i32.sub', boundC(), ['local.get', incVar]]
      return { wrapper: ['block', out,
        ['block', slow,
          ...(bl.exact === false ? [['br_if', slow, ['i32.eqz', cloneNode(bl.fits)]]] : []),
          ['br_if', slow, ['i32.eqz', entered]],
          ...(least ? [['br_if', slow, ['i32.lt_s', left, ['i32.const', down ? least - 1 : least]]]] : []),
          ...setup,
          ...(apart ? [['br_if', slow, ['i32.eqz', apart]]] : []),
          ...bulk,
          ['br', out]],
        rest], newLocalDecls, ordered: true }
    }
    const wrapper = ['block',
      ['if', entered, ['then', ...setup, ...(apart ? [['if', apart, ['then', ...bulk], ['else', rest]]] : bulk)]]]
    return { wrapper, newLocalDecls, ordered: true }
  }
  return { emit, took }
}
