import { nodeEqual as exprEq, cloneNode, walkAst } from '../../ast.js'
import { _isAddressLocal, _isPixelIndexLocal, _offsetLocalStride, laneAccess, isI32Const, isLocalGet, matchConstMulIV, matchLaneAddr, matchLaneOffset, matchMirrorAddr, matchStrideAddr, hasNestedLoopOrCall, indexDefs, addressTees } from './addr-model.js'
import { clearFlowRanges, tagFlowRanges } from '../int-range.js'
import { f64Range } from '../../ir.js'
import { isProfitable } from './cost-model.js'
import { normTee } from './idioms.js'
import { INT_WIDEN_F32, LANE_INFO, LOAD_OPS, STORE_OPS, floatLane } from './lane-tables.js'
import { laneStep, liftCtx, liftFail, liftStmt, peelNarrowConv, refusedFor } from './lift.js'
import { isArr } from './node-utils.js'
import { byCounter } from '../address.js'
import { simdLoop, simdBound } from './scaffold.js'

/**
 * Try to vectorize the inner loop. Returns the replacement node array
 * (synthetic outer block) or null on no match.
 */
// A lane-local written only as `if (cond) L = C` (one constant, no else): the
// flag idiom (`if (a[i] !== b[i]) ok = 0`). Its lift reads the lane shadow
// before writing it, so the shadow starts as a splat of the scalar, and its
// scalar lands after the vector loop: C if any lane took it, else the entry
// value. Returns the constant node, or null for any other write shape.
function constantFlagStore(body, name) {
  let constant = null, ok = true
  const isConst = (v) => isArr(v) && (v[0] === 'i32.const' || v[0] === 'i64.const' || v[0] === 'f32.const' || v[0] === 'f64.const') && v.length === 2
  const sameConst = (v) => isConst(v) && (constant == null ? (constant = v, true) : exprEq(constant, v))
  const flagIf = (n) => isArr(n) && n[0] === 'if' && n.length === 3 && isArr(n[2]) && n[2][0] === 'then' && n[2].length === 2
    && isArr(n[2][1]) && n[2][1][0] === 'local.set' && n[2][1][1] === name && sameConst(n[2][1][2])
  const walk = (n) => {
    if (!ok || !isArr(n)) return
    if (flagIf(n)) { walkAst(n[1], { enter: x => { if ((x[0] === 'local.set' || x[0] === 'local.tee') && x[1] === name) ok = false } }); return }
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === name) { ok = false; return }
    for (let i = 1; i < n.length; i++) walk(n[i])
  }
  for (const s of body) walk(s)
  return ok && constant ? constant : null
}
// The scalar of `name` as a vector of `laneType` lanes, or null when the
// scalar's type has no exact lane splat.
function splatScalar(name, scalarType, laneType) {
  const get = ['local.get', name], splat = LANE_INFO[laneType].splat
  if (scalarType === 'i32' && (laneType === 'i8' || laneType === 'i16' || laneType === 'i32')) return [splat, get]
  if (scalarType === 'i32' && laneType === 'f64') return [splat, ['f64.convert_i32_s', get]]
  if (scalarType === 'i32' && laneType === 'f32') return [splat, ['f32.convert_i32_s', get]]
  if (scalarType === laneType && (laneType === 'i64' || laneType === 'f64' || laneType === 'f32')) return [splat, get]
  return null
}

// A local the lift took for lane data is set in the strip through its v128 shadow alone: a read
// of its scalar the lifted body still holds is of whatever the function left there. The lift
// rewrites a value's reads and keeps an address as it stands, so a local a pass sets to the
// array's base (`fb = base; store(fb + (i << 3), x)`, an in-place store of a fixed-length array)
// and reads in the store's address was one: the strip stored through the base of an earlier
// call, or through zero. Such a loop stays as written.
const readsLaneScalar = (lifted, localKind) => {
  const reads = (n) => isArr(n) && (n[0] === 'local.get' && localKind.get(n[1]) === 'lane' || n.some((c, i) => i > 0 && reads(c)))
  return lifted.some(reads)
}

// A lane-local every pass writes at the body's top level, before any read (laneAccess
// 'write'), and nothing in the pass writes again under a condition: what the loop leaves in
// it is the last pass's value. A strip leaving that pass to the loop as written (an
// over-read of one, scaffold.js simdBound) lands it there.
const writtenEachPass = (body, name) => {
  let top = 0, all = 0
  for (const s of body) {
    if (isArr(s) && s[0] === 'local.set' && s[1] === name) top++
    walkAst(s, { enter: n => { if ((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === name) all++ } })
  }
  return top > 0 && top === all
}

// The f64 locals every truncation of the body reads within i32 range: the flow
// of the body's own clamps and bounded arithmetic (optimize/int-range.js), from
// nothing known of the locals where it starts, decides at each read, and a local
// counts when all its truncated reads agree.
function rangedTruncations(body, fnLocals) {
  const decls = []
  for (const [name, type] of fnLocals) decls.push(['param', name, type])
  const scope = ['func', '$_', ...decls, ...body]
  tagFlowRanges(scope, 2 + decls.length)
  const verdict = new Map()
  for (const s of body) walkAst(s, { enter: n => {
    if (n[0] !== 'i64.trunc_sat_f64_s' && n[0] !== 'i32.trunc_sat_f64_s') return
    const x = n[1]
    if (!isArr(x) || x[0] !== 'local.get') return
    const r = f64Range(x, null, true)
    const ok = !!r && r.lo >= -2147483648 && r.hi <= 2147483647
    verdict.set(x[1], ok && verdict.get(x[1]) !== false)
  } })
  clearFlowRanges(scope)
  const ranged = new Set()
  for (const [name, ok] of verdict) if (ok) ranged.add(name)
  return ranged
}

export function tryVectorize(bl, fnLocals, freshIdRef, pureFuncMap, constLocals) {
  // Consumes the shared scaffold descriptor (matchBlockLoop, computed once by the
  // dispatch). The LICM `$__li` preamble is cloned ahead of the SIMD block; each
  // set is pure & loop-invariant, so the kept scalar tail harmlessly re-runs it.
  if (!bl) return null
  const { incVar, bound, boundLocal, body, preamble, hasGlobalSet: blHasGlobalSet, writes: blWrites, referenced: blReferenced } = bl

  // Bound must be loop-invariant: (local.get $L) or (i32.const N).
  if (!boundLocal && !isI32Const(bound)) return null

  // Detect lane type from the FIRST load in body.
  let laneType = null
  let stride = -1
  const loadStoreSites = []  // {parent, idx, kind:'load'|'store'}
  // Address tees: name → {strideLog2, base}. A `(local.tee NAME (lane-addr))`
  // both validates the load's address AND records NAME so the matching store's
  // `(local.get NAME)` is accepted as the same lane address.
  const addrLocals = new Map()
  // Offset tees: name → strideLog2. A CSE'd `i << K` shared across base
  // pointers (map loops over distinct arrays). Soundness re-checked post-scan.
  const offsetTees = new Map()
  // AoS (array-of-structs) de-interleave: this recognizer alone accepts a pixel-stride
  // access `base[P*i + c]` (interleaved RGB/vec3/complex). allowAos enables it in every
  // shared matcher; aosPix carries P for a CSE'd offset tee; aosPixelStride is the loop's
  // single P (1 = plain stride-1, unchanged). Set once, verified equal across all sites.
  const allowAos = true
  const aosPix = new Map()
  let aosPixelStride = 1
  const mirrorSites = []   // mirror stores a[INV−iv] — invariance of INV checked post-scan
  // Pixel-INDEX locals: `$J = P*i` (the `const j = 3*i` of an AoS loop, kept as its own local
  // pre-watr). A channel address is then `base + ((local.get $J) << K)`; idxTees lets
  // matchLaneOffset resolve $J → pixel-stride P. Value -1 marks an inconsistent local (bail).
  const idxTees = new Map()
  {
    const recordIndex = n => {
      if (!isArr(n) || (n[0] !== 'local.set' && n[0] !== 'local.tee') || typeof n[1] !== 'string' || n.length !== 3) return
      const p = matchConstMulIV(n[2], incVar)
      if (p != null) idxTees.set(n[1], idxTees.has(n[1]) && idxTees.get(n[1]) !== p ? -1 : p)
    }
    for (const s of body) walkAst(s, { enter: recordIndex })
  }

  // Select float computation precision before scanning memory widths. Narrower
  // loads widen and narrower stores round/truncate around that lane. Without
  // float storage, the memory scan below selects the integer lane.
  const isNarrowStore = (lane, sty) => (lane === 'f32' && (sty === 'i16' || sty === 'i8'))
    || (lane === 'f64' && (sty === 'f32' || sty === 'i32' || sty === 'i16' || sty === 'i8'))
  const preFloat = floatLane(body)
  if (preFloat) { laneType = preFloat; stride = LANE_INFO[preFloat].stride }

  // Record a memory site's pixel stride. An AoS stride (P>1) is f64-lane only (the gather/scatter
  // lifts 2 f64 lanes). Strides are collected for the post-scan uniformity gate: EVERY site must
  // share one stride, else the loop mixes stride-1 and stride-P accesses (e.g. AoS-struct loads
  // feeding stride-1 array stores) and a single gather/scatter delta would corrupt the odd sites.
  const siteStrides = []
  const recordAos = (m) => {
    const ps = m.pixelStride || 1
    if (ps > 1) {
      if (laneType !== 'f64') return false
      if (aosPixelStride === 1) aosPixelStride = ps
      if (m.offsetTeeName) aosPix.set(m.offsetTeeName, ps)
    }
    siteStrides.push(ps)
    return true
  }
  // The real address is node[1], unless a folded `offset=N` memarg precedes it (node[1] is the
  // string `offset=N`, node[2] the address) — the AoS channels `d[j+1]`,`d[j+2]` and stencil
  // neighbours arrive this way.
  const memAddr = (node) => (typeof node[1] === 'string' && node[1].startsWith('offset=')) ? node[2] : node[1]

  function scanForLoadsStores(node, parent, pi) {
    if (!isArr(node)) return true
    const op = node[0]
    if (LOAD_OPS[op]) {
      const lt = LOAD_OPS[op]
      // Integer loads feeding float arithmetic retain their storage stride.
      // liftExprV reads exactly the selected number of computation lanes.
      const widenInt = (laneType === 'f32' || laneType === 'f64') && INT_WIDEN_F32[op]
      if (laneType == null) {
        laneType = lt
        stride = LANE_INFO[laneType].stride
      } else if (lt !== laneType && !widenInt && !(laneType === 'f64' && lt === 'f32')) {
        return false
      }
      const m = matchLaneAddr(memAddr(node), incVar, addrLocals, offsetTees, allowAos, aosPix, idxTees)
      if (!m) return false
      if ((1 << m.strideLog2) !== LANE_INFO[lt].stride) return false
      if (!recordAos(m)) return false
      if (m.teeName) addrLocals.set(m.teeName, { strideLog2: m.strideLog2, pixelStride: m.pixelStride, base: m.base })
      if (m.offsetTeeName) offsetTees.set(m.offsetTeeName, m.strideLog2)
      loadStoreSites.push({ parent, idx: pi, kind: 'load' })
      return true
    }
    if (STORE_OPS[op]) {
      const sty = STORE_OPS[op]
      // narrowing store: a narrower element under a wider float lane (`o[i]=narrow(f(x))`,
      // codec encode / downsample). Validate the store address at the narrow element stride
      // (the loop steps `lanes` of the float lane; the partial store writes that many).
      const narrowing = laneType != null && sty !== laneType && isNarrowStore(laneType, sty)
      if (laneType != null && sty !== laneType && !narrowing) return false
      if (laneType == null) { laneType = sty; stride = LANE_INFO[laneType].stride }
      const memarg = typeof node[1] === 'string' && node[1].startsWith('offset=')
      let m = matchLaneAddr(memAddr(node), incVar, addrLocals, offsetTees, allowAos, aosPix, idxTees)
      if (!m) {
        // mirror store `a[INV − iv] = lane` (f64, full-width, no memarg): the
        // descending twin — accepted as its own site class; INV invariance is
        // verified post-scan against the body writes set.
        const mm = !memarg && sty === 'f64' && laneType === 'f64' && matchMirrorAddr(memAddr(node), incVar)
        if (mm && (1 << mm.strideLog2) === stride) {
          mirrorSites.push(mm)
          siteStrides.push(1)
          loadStoreSites.push({ parent, idx: pi, kind: 'store' })
          return scanForLoadsStores(node[2], node, 2)
        }
        return false
      }
      if ((1 << m.strideLog2) !== (narrowing ? LANE_INFO[sty].stride : stride)) return false
      if (!recordAos(m)) return false
      if (m.teeName) addrLocals.set(m.teeName, { strideLog2: m.strideLog2, pixelStride: m.pixelStride, base: m.base })
      if (m.offsetTeeName) offsetTees.set(m.offsetTeeName, m.strideLog2)
      loadStoreSites.push({ parent, idx: pi, kind: 'store' })
      // Recurse into VALUE child (idx 2, or 3 past an offset= memarg) — it's data, not address.
      const valIdx = memarg ? 3 : 2
      if (!scanForLoadsStores(node[valIdx], node, valIdx)) return false
      return true
    }
    // local.set/tee of an address local outside a load/store context (e.g.
    // `(local.set $a (i32.add base (i32.shl i 2)))` as a standalone stmt) —
    // record so a later `(local.get $a)` resolves.
    if ((op === 'local.set' || op === 'local.tee') && typeof node[1] === 'string' && node.length === 3) {
      const valM = matchLaneAddr(['local.tee', node[1], node[2]], incVar, addrLocals, offsetTees, allowAos, aosPix, idxTees)
      if (valM && valM.teeName) {
        addrLocals.set(valM.teeName, { strideLog2: valM.strideLog2, pixelStride: valM.pixelStride, base: valM.base })
      }
      // Standalone offset compute: `(local.set $t (i32.shl i K))` (or AoS `(i32.shl (mul P i) K)`).
      const offM = matchLaneOffset(node[2], incVar, offsetTees, allowAos, aosPix, idxTees)
      if (offM) { offsetTees.set(node[1], offM.strideLog2); if (offM.pixelStride > 1) aosPix.set(node[1], offM.pixelStride) }
    }
    // Recurse into all children
    for (let i = 1; i < node.length; i++) {
      if (!scanForLoadsStores(node[i], node, i)) return false
    }
    return true
  }
  for (const stmt of body) {
    if (!scanForLoadsStores(stmt, null, -1)) return null
  }
  if (blHasGlobalSet) return null  // a global write breaks the "global.get is invariant" splat
  if (!laneType) return null  // no memory ops — vectorizing buys nothing
  if (loadStoreSites.length === 0) return null
  // Uniform stride gate: an AoS loop must have EVERY load/store at the same pixel stride. A mix of
  // stride-1 and stride-P sites can't share one lift stride — bail (stays scalar, always correct).
  if (aosPixelStride > 1 && siteStrides.some(s => s !== aosPixelStride)) return null

  // Soundness gate for offset-tee resolution: every `(local.get $T)` we
  // accepted as `i << K` is only valid if EVERY write of $T is that offset.
  for (const [name, k] of offsetTees) {
    if (_offsetLocalStride(body, name, incVar, allowAos, idxTees) !== k) return null
  }

  // Classify all locals referenced in body.
  // - induction var (incVar): exempt
  // - bound local (if any): must be invariant
  // - each other local: first access must not be a read-then-written pattern
  const writes = blWrites
  if (boundLocal && writes.has(boundLocal)) return null  // bound varies in body → bail
  // a mirror INV written in the body is not invariant — the descending window would drift
  for (const mm of mirrorSites) if (mm.invName && writes.has(mm.invName)) return null
  // AoS gather/scatter and mirror windows don't compose (distinct per-step deltas)
  if (mirrorSites.length && aosPixelStride > 1) return null

  const localKind = new Map()  // name → 'lane' | 'invariant' | 'addr'
  const flagLandings = new Map()  // lane-local → its constant, landed after the vector loop
  const tailLandings = new Set()  // lane-locals the loop as written lands, running the last pass
  // Plan-level referenced-names census (bl.referenced) — every locally-touched name.
  const referenced = blReferenced

  for (const name of referenced) {
    if (name === incVar) continue
    if (writes.has(name)) {
      const access = laneAccess(body, name, bl.outsideReads)
      if (access === 'read') return refusedFor('carried')  // loop-carried (reduction or stencil)
      // A live-out lane-local never lands from its shadow: a constant flag
      // (constantFlagStore) lands after the loop, one every pass writes lands in the
      // last pass, which the strips leave to the loop as written (writtenEachPass).
      if (access === 'liveout') {
        const flag = constantFlagStore(body, name)
        if (flag && splatScalar(name, fnLocals.get(name), laneType)) flagLandings.set(name, flag)
        else if (writtenEachPass(body, name)) tailLandings.add(name)
        else return null
      }
      // Discriminate lane-data vs address-tee. Address tees hold i32 addresses,
      // not vector data. We classify by checking the local's declared type.
      const decl = fnLocals.get(name)
      if (decl === 'i32' && (addrLocals.has(name) || offsetTees.has(name) || _isAddressLocal(body, name, incVar) || _isPixelIndexLocal(body, name, incVar))) {
        localKind.set(name, 'addr')
      } else {
        localKind.set(name, 'lane')
      }
    } else {
      localKind.set(name, 'invariant')
    }
  }

  // Each rewrite below moves a lane local's definition to its one use, later in the body. The
  // scalar loop evaluates the definition where it stands, so the move holds only where the
  // definition commutes with everything between them and with the use's operands: no store, no
  // call where it loads (a load moved past a store reads what the scalar loop's load had not: the
  // swap `t = d[i]; d[i] = s[i]; s[i] = t` over two views of one buffer), no call and no global's
  // write where it reads a global, no write of a local it reads, and no read or write of one it
  // sets (a tee of an address a statement between reads). A definition that writes or calls
  // itself stays where it is.
  const movesTo = (list, def, use) => {
    const d = list.indexOf(def), u = list.indexOf(use)
    if (d < 0 || u <= d) return false
    const reads = new Set(), sets = new Set()
    let loads = false, globals = false, effect = false
    walkAst(def[2], { enter: n => {
      const op = n[0]
      if (op === 'local.get') reads.add(n[1])
      else if (op === 'local.tee' || op === 'local.set') sets.add(n[1])
      else if (op === 'global.get') globals = true
      else if (LOAD_OPS[op] || op.startsWith('v128.load') || op === 'memory.size') loads = true
      else if (STORE_OPS[op] || op.startsWith('v128.store') || op.startsWith('memory.') || op.startsWith('call') || op === 'global.set') effect = true
    } })
    if (effect) return false
    let ok = true
    const scan = (n) => walkAst(n, { enter: c => {
      if (!ok) return false
      const op = c[0]
      if (STORE_OPS[op] || op.startsWith('v128.store') || (op.startsWith('memory.') && op !== 'memory.size')) ok = !loads
      else if (op.startsWith('call')) ok = !loads && !globals
      else if (op === 'global.set') ok = !globals
      else if ((op === 'local.set' || op === 'local.tee') && (reads.has(c[1]) || sets.has(c[1]))) ok = false
      else if (op === 'local.get' && sets.has(c[1])) ok = false
    } })
    for (let i = d + 1; i < u && ok; i++) scan(list[i])
    for (let i = 1; i < use.length && ok; i++) scan(use[i])
    return ok
  }

  // A ToInt32 (`|0`) narrowing conversion is commonly CSE'd into its own lane-local just before
  // the store (`set $t (…trunc_sat…); store addr (local.get $t)`), hiding it from the
  // narrowing-store path (liftStmt would then lift the i32 wrap in the f64 lane and bail). When
  // such a lane-local is read exactly once by a narrowing store, inline the conversion back into
  // the store so peelNarrowConv/narrowStore handle it. The original set survives in the scalar
  // remainder; this only reshapes the SIMD lift (and bails cleanly if liftStmt still declines).
  let body2 = body
  {
    const getCount = new Map()
    const countGets = n => { if (n[0] === 'local.get' && typeof n[1] === 'string') getCount.set(n[1], (getCount.get(n[1]) || 0) + 1) }
    for (const s of body) walkAst(s, { enter: countGets })
    const dropped = new Set()
    const inlined = body.map(s => {
      if (isArr(s) && STORE_OPS[s[0]] && s.length === 3 && STORE_OPS[s[0]] !== laneType &&
          isLocalGet(s[2]) && localKind.get(s[2][1]) === 'lane' && getCount.get(s[2][1]) === 1) {
        const def = body.find(x => isArr(x) && x[0] === 'local.set' && x[1] === s[2][1] && x.length === 3)
        if (def && peelNarrowConv(def[2], STORE_OPS[s[0]]) && movesTo(body, def, s)) { dropped.add(def); return [s[0], s[1], def[2]] }
      }
      return s
    })
    if (dropped.size) body2 = inlined.filter(s => !dropped.has(s))
  }

  // The SAME CSE hides an i32 add/sub's own operand from the arithmetic-recovery lift
  // (liftAddSubOfConverts, below): `a[i]+b[i]` into a same-type Int32Array store can't prove
  // i32.add's native fast path, so jz computes it in f64 and ToIntN-wraps it back via wrapIntIR
  // — but sinks the f64.add/sub into its own lane-local first (wrapIntIR's own doc: its argument
  // must be a pre-temped, re-evaluable node), so the store's canon reads a bare `$t` at each of
  // its 4 probe sites instead of carrying the add/sub inline. Unlike the narrowing case above
  // (sty≠laneType, one read), this is a SAME-type store (sty===laneType) reading `$t` up to 4
  // times — generalize: when `$t`'s only def is `f64.add/sub(convert,convert)` and EVERY read of
  // `$t` in the whole body is inside this one store, splice the def back in at every occurrence
  // and drop the separate local.set (dead once inlined).
  if (laneType === 'i32') {
    const setDefs = new Map()
    for (const s of body2) {
      if (isArr(s) && s[0] === 'local.set' && typeof s[1] === 'string' && s.length === 3)
        setDefs.set(s[1], setDefs.has(s[1]) ? null : s)   // a second def disqualifies (not single-assign)
    }
    const getCount3 = new Map()
    const countGets3 = n => { if (n[0] === 'local.get' && typeof n[1] === 'string') getCount3.set(n[1], (getCount3.get(n[1]) || 0) + 1) }
    for (const s of body2) walkAst(s, { enter: countGets3 })
    const isAddSubOfConverts = (v) => {
      if (!isArr(v) || (v[0] !== 'f64.add' && v[0] !== 'f64.sub') || v.length !== 3) return false
      const isConv = (n) => isArr(n) && (n[0] === 'f64.convert_i32_s' || n[0] === 'f64.convert_i32_u') && n.length === 2
      return isConv(v[1]) && isConv(v[2])
    }
    const substAll = (n, nm, val) => {
      if (!isArr(n)) return n
      if (n[0] === 'local.get' && n[1] === nm) return cloneNode(val)
      return n.map(x => substAll(x, nm, val))
    }
    const dropped3 = new Set()
    body2 = body2.map(s => {
      if (!(isArr(s) && STORE_OPS[s[0]] && STORE_OPS[s[0]] === laneType && s.length === 3)) return s
      const names = new Set()
      walkAst(s[2], { enter: n => { if (n[0] === 'local.get' && typeof n[1] === 'string') names.add(n[1]) } })
      let val = s[2], changed = false
      for (const nm of names) {
        if (localKind.get(nm) !== 'lane') continue
        const def = setDefs.get(nm)
        if (!def || !isAddSubOfConverts(def[2]) || !movesTo(body2, def, s)) continue
        let inStore = 0
        walkAst(val, { enter: n => { if (n[0] === 'local.get' && n[1] === nm) inStore++ } })
        if (inStore !== getCount3.get(nm)) continue   // read outside this store too — not safe to drop
        val = substAll(val, nm, def[2])
        dropped3.add(def)
        changed = true
      }
      return changed ? [s[0], s[1], val] : s
    })
    if (dropped3.size) body2 = body2.filter(s => !dropped3.has(s))
  }

  // A signum ternary (`a<0?-1:1`) is commonly CSE'd into its own lane-local just before its
  // sole use (`set $s (select (i32.const -1)(i32.const 1) COND); … f64.convert_i32_s($s) …`),
  // hiding it from liftExprV's `f64.convert_i32_s(select …)` fusion (below), which only matches
  // the select INLINE. Post-watr this local hop would already be copy-propagated away; pre-watr
  // it survives. When such a lane-local is read exactly once, and that read is inside a
  // `f64.convert_i32_s`, inline the select back — same "sink a single-use def into its sole
  // specialized consumer" trick as the narrowing-store case above.
  {
    const getCount2 = new Map()
    const countGets2 = n => { if (n[0] === 'local.get' && typeof n[1] === 'string') getCount2.set(n[1], (getCount2.get(n[1]) || 0) + 1) }
    for (const s of body2) walkAst(s, { enter: countGets2 })
    const dropDefs = new Set()
    const inlineSign = (n, stmt) => {
      if (!isArr(n)) return n
      if (n[0] === 'f64.convert_i32_s' && n.length === 2 && isArr(n[1]) && n[1][0] === 'local.get' &&
          typeof n[1][1] === 'string' && getCount2.get(n[1][1]) === 1) {
        const nm = n[1][1]
        const def = body2.find(x => isArr(x) && x[0] === 'local.set' && x[1] === nm && x.length === 3)
        if (def && isArr(def[2]) && def[2][0] === 'select' && def[2].length === 4 && isI32Const(def[2][1]) && isI32Const(def[2][2]) && movesTo(body2, def, stmt)) {
          dropDefs.add(def)
          return ['f64.convert_i32_s', def[2]]
        }
      }
      return n.map((c, i) => i === 0 ? c : inlineSign(c, stmt))
    }
    const inlined2 = body2.map(s => inlineSign(s, s))
    // Two-pass: inlineSign allocates a fresh array for every node it visits (even unchanged
    // ones), so filtering `inlined2` by `dropDefs.has(...)` would fail on reference identity —
    // `dropDefs` holds references into the PRE-map `body2`, so the drop-filter must run against
    // `body2` (matching indices into `inlined2`), not against the mapped output.
    if (dropDefs.size) body2 = body2.map((s, i) => dropDefs.has(s) ? null : inlined2[i]).filter(s => s != null)
  }

  // Build lifted body. If anything fails to lift, bail.
  const newLanedLocals = new Map()  // origName → laneName (bare string; see getOrAllocLanedLocal)
  const extraLocals = []  // canon temps allocated during lift
  const ctx = liftCtx(laneType, incVar, localKind, freshIdRef, fnLocals, newLanedLocals, extraLocals, aosPixelStride, pureFuncMap, constLocals)
  if (laneType === 'f64') ctx.i32Ranged = rangedTruncations(body, fnLocals)
  const lifted = []
  for (const s of body2) {
    const r = liftStmt(s, ctx)
    if (ctx.fail) return null
    if (r != null) {
      if (Array.isArray(r) && r[0] === '__seq__') lifted.push(...r.slice(1))
      else lifted.push(r)
    }
  }
  if (lifted.length === 0 || readsLaneScalar(lifted, localKind)) return null

  // Generate fresh names
  const id = freshIdRef.next++
  const simdBoundName = `$__simd_bound${id}`

  const info = LANE_INFO[laneType]
  const lanes = info.lanes

  // Build SIMD prefix block.
  const boundExpr = boundLocal
    ? ['local.get', boundLocal]
    : bound  // i32.const N
  const simdBlock = simdLoop(id, incVar, simdBoundName, [...lifted,
    ['local.set', incVar, ['i32.add', ['local.get', incVar], ['i32.const', lanes]]]], bl.dir)

  // Bound setup: align the SPAN, not the bound — simdBound = iv + ((bound − iv)
  // & ~(lanes−1)). `bound & mask` assumed a 0 entry: a loop entering at k=1
  // (symmetric fills start past the DC bin) would run its last vector step at
  // k = bound−1 and overrun one lane past the bound. iv holds the entry value
  // here (the setup precedes the SIMD block).
  const boundSetup = ['local.set', simdBoundName, simdBound(incVar, boundExpr, lanes, tailLandings.size ? 1 : 0, bl.dir)]

  // A flag's lane shadow starts as the scalar's splat (its lift keeps lanes the
  // condition spares); after the loop the scalar takes the constant when any
  // lane did, else keeps its entry value, and the scalar tail continues from
  // there. "Any lane did" is asked of the BITS — xor against the entry splat,
  // any_true — not of a lane compare: bitselect leaves an untouched lane
  // bit-identical to its entry, while a float `ne` reads a NaN entry as changed
  // and would land the constant with no mismatch at all, even at zero trips.
  // The lift allocated the shadow when it took the flag's `if`; a flag with no
  // shadow was never lifted, and vectorizing without it would drop its stores.
  const flagInit = [], flagLand = []
  for (const [name, constant] of flagLandings) {
    const laneName = newLanedLocals.get(name)
    if (!laneName) return null
    const splat = () => splatScalar(name, fnLocals.get(name), laneType)
    flagInit.push(['local.set', laneName, splat()])
    flagLand.push(['if', ['v128.any_true', ['v128.xor', ['local.get', laneName], splat()]], ['then', ['local.set', name, cloneNode(constant)]]])
  }
  // Synthetic outer wrapper — has no result, no label, just sequences.
  // A clone of any LICM-hoisted preamble runs first (so the SIMD block sees the
  // invariant); the original block is preserved unchanged as the scalar tail (which
  // re-runs the preamble harmlessly — it is loop-invariant).
  const wrapper = ['block', ...preamble.map(cloneNode), boundSetup, ...flagInit, simdBlock, ...flagLand, bl.blockNode]

  // Locals to add to function header.
  const newLocalDecls = [
    ['local', simdBoundName, 'i32'],
    ...[...newLanedLocals.values()].map(laneName => ['local', laneName, 'v128']),
    ...extraLocals,
  ]

  return { wrapper, newLocalDecls, landed: new Set([...flagLandings.keys(), ...tailLandings]) }
}

// The integer operators of an index computed from the counter (counterGather).
const INDEX_OPS = new Set(['i32.add', 'i32.sub', 'i32.mul', 'i32.shl', 'i32.shr_s', 'i32.shr_u', 'i32.and', 'i32.or', 'i32.xor'])

// The general map: an elementwise loop whose addresses are affine in the counter at
// coefficient one (a sum's, optimize/address.js `byCounter`, not a list of shapes), over any lane
// type. An index temporary (`const a = i + j, b = a + half`) stands for its definition
// (addr-model.js indexDefs), and a loop ending in a run of counter steps (`j++, k += step`,
// scaffold.js ivRun) takes its secondary counters too: an index affine in one gathers, lane L
// reading the element at k + L·step (lift.js gatherLanes), the strip advancing it by
// lanes·step. A store and another access of one array keep their order by the one legality
// (legality.js): a constant distance the strip's order keeps, an invariant one behind the
// test where the strip opens (`a[i] = a[i - k] + b[i]` for a runtime `k`). It lifts where the
// cost model says a step of the lanes does less than the passes it replaces (isProfitable).
export function tryGeneralMap(node, fnLocals, freshIdRef, bl) {
  if (!bl) return null
  const { incVar, bound, boundLocal, body, preamble, hasGlobalSet: blHasGlobalSet, writes, referenced: blReferenced, ivs = [] } = bl
  if (blHasGlobalSet) return null
  if (!boundLocal && !isI32Const(bound)) return null

  // Nested loop / non-$math call breaks the "every site is one straight-line lane op" assumption.
  if (body.some(hasNestedLoopOrCall)) return null

  // i32-domain affine proof only: no toroidal wrap, no float-derived index (stencil-specific).
  // An index temporary (`const a = i + j`) stands for its definition, and an address tee
  // (`o + i` teed at `px[o + i]` and read at `py[o + i]`, addr-model.js addressTees) for its value.
  const tees = addressTees(body, fnLocals)
  const defs = new Map([...indexDefs(body, fnLocals, bl.outsideReads), ...tees])
  const ivCoeff = n => byCounter(n, incVar, writes, defs)?.c ?? null
  // A secondary counter (`k += step` beside `j++`) moves by its step per iteration: an
  // index affine in it GATHERS, lane L reading the element at k + L·step. Its own solver
  // counts the exit counter as varying, so an index is affine in one counter or the other.
  const ivWrites = new Set(writes).add(incVar)
  const ivCoeffs = ivs.map(iv => [iv, n => byCounter(n, iv.name, ivWrites, defs)?.c ?? null])
  const gathers = new Map()   // load node → the secondary counter its lanes follow
  const reads = new Map()     // load node → -1, a read stepping back
  const gatherOf = (addr) => {
    // (a tee other than an address tee would take each lane's value: lane 0 runs an address
    // tee, the other lanes read its value through the definition, lift.js gatherLanes)
    let tee = false
    walkAst(addr, { enter: c => { if (c[0] === 'local.tee' && !tees.has(c[1])) tee = true } })
    if (tee) return null
    for (const [iv, coeff] of ivCoeffs) {
      const m = matchStrideAddr(addr, stride, writes, new Map(), new Map(), coeff)
      if (m) return { iv, ...m }
    }
    return counterGather(addr)
  }
  // Any other index the exit counter computes with the loop's invariants (a field of a strided
  // record `pts[2 * (o + i) + 1]`, a column `m[i * w + c]`) gathers too, lane L reading what
  // iteration i + L reads. Lane L reads before lane 0 stores: its base is stored nowhere in the
  // loop (below), and another base that may be the same array is the strip's entry test
  // (alias.js gateStrips). The index temporaries on the way stay scalar.
  const indexNames = new Set()
  // whether `x` is integer arithmetic over the counter (`moves`), constants, globals, unwritten
  // locals and index temporaries (collected into `via`); false for anything else
  const counterIndex = (x, via, moves) => {
    if (isI32Const(x) || (isArr(x) && x[0] === 'global.get')) return true
    if (isLocalGet(x)) {
      if (x[1] === incVar) return moves.at = true
      if (defs.has(x[1])) return via.add(x[1]), counterIndex(defs.get(x[1]), via, moves)
      return !writes.has(x[1]) && fnLocals.get(x[1]) === 'i32'
    }
    if (isArr(x) && x[0] === 'local.tee' && x.length === 3 && tees.has(x[1])) return via.add(x[1]), counterIndex(x[2], via, moves)
    return isArr(x) && x.length === 3 && INDEX_OPS.has(x[0]) && counterIndex(x[1], via, moves) && counterIndex(x[2], via, moves)
  }
  const counterGather = (addr) => {
    // (an address held in a temporary is its definition: a record's pointer, `p = rows + i * 24`,
    // set by a statement or teed at the first field's read, and read at the others')
    const held = new Set()
    while (isArr(addr) && (addr[0] === 'local.tee' && addr.length === 3 && tees.has(addr[1]) || isLocalGet(addr) && defs.has(addr[1]))) {
      held.add(addr[1])
      addr = defs.get(addr[1])
    }
    if (!isArr(addr) || addr[0] !== 'i32.add' || addr.length !== 3) return null
    for (const [bi, oi] of [[1, 2], [2, 1]]) {
      const base = addr[bi], via = new Set(held), moves = { at: false }
      const invariant = (isLocalGet(base) && !writes.has(base[1])) || (isArr(base) && base[0] === 'global.get')
      if (!invariant || !counterIndex(addr[oi], via, moves) || !moves.at) continue
      for (const name of via) indexNames.add(name)
      return { iv: { name: incVar, step: ['i32.const', 1] }, base, idx: addr[oi] }
    }
    return null
  }

  // Address match: `base + (IDX << K)` (either operand order), IDX affine coefficient 1,
  // K matching the site's own element stride; tee-CSE resolved via addrTees/offTees.
  let laneType = null, stride = -1
  const offTees = new Map(), addrTees = new Map()
  const sites = []   // { kind, base, idx, memBytes }
  const matchAddr = (addr, expectStride = stride) => matchStrideAddr(addr, expectStride, writes, offTees, addrTees, ivCoeff)
  const scan = (n, parent, pi) => {
    if (!isArr(n)) return true
    const op = n[0]
    if (LOAD_OPS[op]) {
      let addr = n[1], memBytes = 0
      if (typeof addr === 'string' && addr.startsWith('offset=')) { memBytes = +addr.slice(7); addr = n[2] }
      const lt = LOAD_OPS[op]
      if (laneType == null) { laneType = lt; stride = LANE_INFO[lt].stride }
      else if (lt !== laneType) return false
      const m = matchAddr(addr, stride)
      if (m) { sites.push({ kind: 'load', base: m.base, idx: m.idx, memBytes }); return true }
      // (a read one element back a trip, `x[n - 1 - i]`: one load and the lanes reversed, lift.js steppedRead)
      if (byCounter(addr, incVar, writes, defs)?.c === -stride) { reads.set(n, -1); sites.push({ kind: 'load', base: null, idx: null, memBytes }); return true }
      const g = gatherOf(addr)
      if (!g) return false
      gathers.set(n, g.iv)
      sites.push({ kind: 'gather', base: g.base, idx: g.idx, memBytes })
      return true
    }
    if (STORE_OPS[op]) {
      if (n.length !== 3) return false
      const st = STORE_OPS[op]
      if (laneType == null) { laneType = st; stride = LANE_INFO[st].stride }
      else if (st !== laneType) return false
      const m = matchAddr(n[1])
      if (!m) return false
      sites.push({ kind: 'store', base: m.base, idx: m.idx, memBytes: 0 })
      return scan(n[2], n, 2)
    }
    if ((op === 'local.set' || op === 'local.tee') && typeof n[1] === 'string' && n.length === 3) {
      const v = n[2]
      if (isArr(v) && v[0] === 'i32.shl' && v.length === 3 && isI32Const(v[2]) && stride > 0 && (1 << v[2][1]) === stride && ivCoeff(v[1]) === 1) offTees.set(n[1], v[1])
      else matchAddr(['local.tee', n[1], v])
    }
    for (let i = 1; i < n.length; i++) if (!scan(n[i], n, i)) return false
    return true
  }
  for (const s of body) if (!scan(s, null, -1)) return null
  if (!laneType || !sites.some(s => s.kind === 'store') || !sites.some(s => s.kind !== 'store')) return null
  // A gathered lane reads memory no store of the body reaches: its base is never stored.
  for (const g of sites) if (g.kind === 'gather' && sites.some(s => s.kind === 'store' && exprEq(normTee(s.base), normTee(g.base)))) return null

  // (the order of the bytes two sites of one array touch is the one legality's: a constant
  // distance decided by the order a strip runs them in, any other behind a test, legality.js)

  // A scalar local whose every write is address/offset-shaped (an addrTees/offTees entry, or
  // matches the SAME address grammar directly) is index arithmetic, not lane data — kept scalar
  // in the lift (tryVectorize's own `_isAddressLocal` pattern, ported onto this pass's matchAddr).
  const _isAddrLocalGM = (name) => {
    let onlyAddr = true, found = false
    const inspect = n => {
      if (!isArr(n) || (n[0] !== 'local.tee' && n[0] !== 'local.set') || n[1] !== name || n.length !== 3) return
      found = true
      const m = matchAddr(['local.tee', name, n[2]])
      if (!m && !(isArr(n[2]) && n[2][0] === 'i32.shl' && n[2].length === 3 && isI32Const(n[2][2]) && ivCoeff(n[2][1]) === 1)) onlyAddr = false
      return false
    }
    for (const s of body) walkAst(s, { enter: inspect })
    return found && onlyAddr
  }

  // Classify every referenced local (tryVectorize's own convention, ported — NOT tryStencil's
  // stricter ty===laneType gate): induction var exempt; a WAT-i32 local proven pure address/
  // offset arithmetic is 'addr' (kept scalar); every OTHER written local is 'lane' data
  // (first access must be a write — a read-before-write is a loop-carried scalar, REDUCTION's
  // job, not this pass's); every unwritten local is 'invariant'. Declared WAT type is
  // deliberately NOT gated here: jz's overflow-safe integer-arithmetic idiom (`a[i]+b[i]` into
  // an Int32Array store, unprovable native-i32-add-in-range) computes the sum in an f64-typed
  // temp (`f64.add(convert_i32_s(A), convert_i32_s(B))`) even under an i32 lane — liftExprV's
  // own `liftAddSubOfConverts` dispatch (called from liftStmt's ordinary 'lane' local.set path,
  // no special-casing needed here) already lifts that shape to `i32x4.add` correctly. A local
  // whose value liftStmt/liftExprV genuinely can't lift under this lane type fails closed
  // (`ctx.fail`, checked below) — never a silent miscompile, same safety net tryVectorize relies on.
  // A secondary counter, or an index temporary that moves with a counter, is index
  // arithmetic too: its lane-0 value addresses the vector, and as lane data it fails closed.
  const movesWithCounter = (name) => defs.has(name) &&
    (ivCoeff(['local.get', name]) === 1 || ivCoeffs.some(([, coeff]) => coeff(['local.get', name]) === 1))
  const localKind = new Map()
  for (const name of blReferenced) {
    if (name === incVar) continue
    const ty = fnLocals.get(name)
    if (ivs.some(iv => iv.name === name) || movesWithCounter(name) || indexNames.has(name) || tees.has(name)) { localKind.set(name, 'addr'); continue }
    if (ty === 'i32' && (addrTees.has(name) || offTees.has(name) || _isAddrLocalGM(name))) { localKind.set(name, 'addr'); continue }
    if (writes.has(name)) {
      const access = laneAccess(body, name, bl.outsideReads)
      if (access === 'read' || access === 'liveout') return null   // loop-carried, or carried out with no way to land it
      localKind.set(name, 'lane')
    } else localKind.set(name, 'invariant')
  }

  const newLanedLocals = new Map(), extraLocals = []
  const ctx = liftCtx(laneType, incVar, localKind, freshIdRef, fnLocals, newLanedLocals, extraLocals)
  ctx.gathers = gathers
  ctx.indexDefs = defs
  if (reads.size) ctx.reads = reads
  const lifted = []
  for (const s of body) {
    const r = liftStmt(s, ctx)
    if (ctx.fail) return null
    if (r != null) { if (Array.isArray(r) && r[0] === '__seq__') lifted.push(...r.slice(1)); else lifted.push(r) }
  }
  if (!lifted.length || readsLaneScalar(lifted, localKind)) return null
  // Cost model (Part 2 — see the header doc right before tryGeneralMap): decline
  // when the vector step costs at least as much per lane as the scalar iteration it replaces.
  if (!isProfitable(body, lifted, LANE_INFO[laneType].lanes))
    return liftFail(ctx, 'not profitable: vector cost/lane ≥ scalar cost', 'cost')

  const id = freshIdRef.next++
  const simdBoundName = `$__simd_bound${id}`
  const info = LANE_INFO[laneType], lanes = info.lanes
  const boundExpr = boundLocal ? ['local.get', boundLocal] : bound
  const boundSetup = ['local.set', simdBoundName, simdBound(incVar, boundExpr, lanes, 0, bl.dir)]
  const simdBlock = simdLoop(id, incVar, simdBoundName, [...lifted,
    ...ivs.map(({ name, step }) => ['local.set', name, ['i32.add', ['local.get', name], laneStep(step, lanes)]]),
    ['local.set', incVar, ['i32.add', ['local.get', incVar], ['i32.const', lanes]]]], bl.dir)
  const wrapper = ['block', ...preamble.map(cloneNode), boundSetup, simdBlock, bl.blockNode]
  const newLocalDecls = [['local', simdBoundName, 'i32'], ...[...newLanedLocals.values()].map(laneName => ['local', laneName, 'v128']), ...extraLocals]
  // (its secondary counters step by their lanes)
  return { wrapper, newLocalDecls, inductions: ivs.map(iv => iv.name) }
}
