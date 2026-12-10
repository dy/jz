/**
 * Peephole / rewrite family: the fused bottom-up peephole+inline+memarg walk
 * (fusedRewrite/walkRewrite — the generic rewrite walker), the branchless
 * select conversions (boolConvertToSelect, if→select inside walkRewrite),
 * and the late ptr_offset inliner (inlinePtrOffsetFastPass) + its
 * v128-memarg twin (foldV128Memargs). Loop rotation runs on the tape;
 * condition canonicalization belongs to watr.
 *
 * @module optimize/peephole
 */
import { simplifyCast } from 'watr/optimize'
import { LAYOUT, FORWARDING_MASK, atomNanHex, STR_INTERN_BIT } from '../../layout.js'
import { nanboxF64 } from '../abi/index.js'
import { findBodyStart, isPureIR, hasExpensiveOp, f64Range, cloneIR, valueTruthyIR, numberNanIR } from '../ir.js'
import { foldIntCompare, narrowI32, int32Operand, guardedInt32Operand } from '../ir/numeric.js'
import { isLeaf, walkAst, nodeEqual } from '../ast.js'
import { clearFlowRanges, tagFlowRanges } from './int-range.js'
import { rewriteBy, immediate, WALK, HELPERS, LOADS } from './rules.js'
import { IR_FULL, irSize } from '../growth.js'
import { joinByteLoads } from './byte-reads.js'
import { TESTS, quietScalar } from './op-sets.js'
const TWO_63 = 2 ** 63

const MEMOP = /^[fi](32|64)\.(load|store)(\d+(_[su])?)?$/
const UNDEF_BITS = atomNanHex(2)

/**
 * `f64 ± (cond ? 1 : 0)` → branchless f64 `select`, killing the i32↔f64 domain cross.
 *
 * `err = old - (old >= t)` and friends compile to `f64.sub(X, f64.convert_i32_s(cmp))`.
 * The convert (cvtsi2sd) round-trips the comparison result out of a GPR back into an
 * XMM register — a domain-crossing op that sits ON the value's def chain. In the
 * per-pixel error-diffusion sweeps (Floyd–Steinberg / Atkinson / JJN) and scalar IIR
 * thresholds this chain is the loop-carried critical path, so that one cross roughly
 * doubles the per-step latency (V8 keeps the JS threshold entirely in the FP domain).
 *
 * `X - (B?1:0) ≡ (B ? X-1 : X) ≡ select(X-1, X, B)`, and `X + (B?1:0) ≡ select(X+1, X+0, B)`:
 * `X + 0` is not X where X is -0, which it turns to +0 (`X - 0` is X for every X),
 * so the add form keeps the add on its arm of no step. Neither leaves the f64
 * domain. `select` evaluates BOTH arms, so X must be a
 * side-effect-free duplicable leaf (a `local.get`/const); B is the i32 condition,
 * evaluated once (exactly as the convert did). A pure win on latency-bound recurrences;
 * speed-gated (it adds a const + an arithmetic op — a size↔speed trade) — off at 'size'.
 */
export function boolConvertToSelect(fn) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  // Pass 1 — a local whose EVERY definition is a comparison carries a value ∈ {0,1};
  // `err = old - on` (on reused by putBW) reaches us as `convert(local.get $on)`, and a
  // versioned loop defines the same `$on` once per copy. A param is EXCLUDED even if
  // reassigned by comparisons only: its incoming arg is unconstrained, so a read before
  // the reassignment isn't 0/1. (A plain local read before its def is safe — wasm
  // zero-inits it to 0 = false, which select preserves.)
  const params = new Set()
  for (let i = 2; i < fn.length; i++) if (Array.isArray(fn[i]) && fn[i][0] === 'param') params.add(fn[i][1])
  const defCount = new Map(), defIsCmp = new Map()
  walkAst(fn, { enter: n => {
    if (!Array.isArray(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') {
      defCount.set(n[1], (defCount.get(n[1]) || 0) + 1)
      const cmp = Array.isArray(n[2]) && TESTS.has(n[2][0])
      defIsCmp.set(n[1], (defIsCmp.has(n[1]) ? defIsCmp.get(n[1]) : true) && cmp)
    }
  } })
  const boolLocals = new Set()
  for (const name of defCount.keys()) if (defIsCmp.get(name) && !params.has(name)) boolLocals.add(name)

  const isBool01 = (n) => Array.isArray(n) &&
    (TESTS.has(n[0]) || (n[0] === 'local.get' && boolLocals.has(n[1])))

  // Pass 2 — bottom-up rewrite.
  const rewrite = (n) => {
    if (!Array.isArray(n)) return n
    for (let i = 1; i < n.length; i++) n[i] = rewrite(n[i])
    if ((n[0] === 'f64.sub' || n[0] === 'f64.add') && n.length === 3) {
      const conv = (m) => Array.isArray(m) && (m[0] === 'f64.convert_i32_s' || m[0] === 'f64.convert_i32_u') && isBool01(m[1])
      // `X - bool`, `X + bool`, or (add is commutative) `bool + X`.
      let X = null, B = null
      if (conv(n[2]) && isLeaf(n[1])) { X = n[1]; B = n[2][1] }
      else if (n[0] === 'f64.add' && conv(n[1]) && isLeaf(n[2])) { X = n[2]; B = n[1][1] }
      if (X) return ['select', [n[0], cloneIR(X), ['f64.const', 1]], n[0] === 'f64.add' ? ['f64.add', cloneIR(X), ['f64.const', 0]] : cloneIR(X), B]
    }
    return n
  }
  rewrite(fn)
}

// The memarg fold, one for the three passes that make an address: fusedRewrite's walk,
// the lane lift's v128 accesses (foldV128Memargs) and the addresses a word narrowed from
// an i64 reshapes (refoldMemargs, optimize/int-narrow.js narrowWrappedWords). The constant
// of an address moves into its access's offset: `(load (i32.add B K))` reads
// `(load offset=K B)`. An i32.add wraps mod 2^32 where a memarg adds without wrapping, so
// the two are the same where B + K does not wrap (the relation NO_WRAP, optimize/rules.js),
// which jz holds by what an address is: an access addresses its object, B an offset inside
// memory (a base, plus an index proven or checked inside the object) and K a displacement
// below 2^31 within it. A constant at or past 2^31 is a word below zero, no displacement.
// test/rules.js runs the fold on that domain; test/rules-population.js reads and writes
// outside arrays at every level, where the checks keep the access from memory.
// `lift` first moves the constants of the address's sums to its root (`(x + K) << S` is
// `(x << S) + (K << S)` modulo 2^32) where the scaled and summed constant is the integer as
// written, no sum that wrapped. The rest is then the same subtree for every field of one
// record (`code[o]`, `code[o + 1]`), which value numbering shares.
const word = (n) => Array.isArray(n) && n[0] === 'i32.const' && n.length === 2 ? immediate('i32.const', n[1]) : null
const isConst = (n) => Array.isArray(n) && n[0] === 'i32.const' && typeof n[1] === 'number'
const exact = (k) => k === (k | 0)
// The constant of sum `a` that may leave it, or null: any below zero, and one above zero where the
// sum's rest is known to be at least zero (optimize/rules.js `leaves`).
const leaving = (a) => {
  const k = Array.isArray(a) && a[0] === 'i32.add' && a.length === 3 ? word(a[2]) : null
  return k !== null && (k < 0 || a.rest0 === true) ? k : null
}
const liftConst = (n) => {
  if (!Array.isArray(n)) return n
  const s = n[0] === 'i32.shl' && n.length === 3 ? word(n[2]) : null
  if (s !== null && s >= 0 && s < 32) {
    const a = liftConst(n[1]), k = leaving(a)
    if (k !== null && exact(k * 2 ** s)) {
      const sum = ['i32.add', ['i32.shl', a[1], n[2]], ['i32.const', k * 2 ** s]]
      if (k > 0) sum.rest0 = true
      return sum
    }
    return a === n[1] ? n : ['i32.shl', a, n[2]]
  }
  if (n[0] === 'i32.add' && n.length === 3) {
    let a = liftConst(n[1]), b = liftConst(n[2])
    if (word(a) !== null) [a, b] = [b, a]
    const ka = leaving(a) ?? 0
    const kb = word(b) ?? leaving(b) ?? 0
    if ((!ka && !kb) || !exact(ka + kb)) return a === n[1] && b === n[2] ? n : ['i32.add', a, b]
    const ra = ka ? a[1] : a, rb = word(b) !== null ? null : kb ? b[1] : b
    const sum = ['i32.add', rb ? ['i32.add', ra, rb] : ra, ['i32.const', ka + kb]]
    // (one rest, at least zero where it left a marked sum or stood in one)
    if (!rb && (ka > 0 || n.rest0 === true)) sum.rest0 = true
    return sum
  }
  return n
}
/** Fold the constant of access `n`'s address into its offset, in place (`lift`: the constants of the address's sums first). */
function foldMemarg(n, lift = false) {
  let k = 1, offset = 0, align = null
  for (; k < n.length && typeof n[k] === 'string'; k++) {
    if (n[k].startsWith('offset=')) offset = Number(n[k].slice(7))
    else if (n[k].startsWith('align=')) align = n[k]
    else return   // (a memory index: left as it is)
  }
  if (k >= n.length) return
  if (lift) n[k] = liftConst(n[k])
  const addr = n[k]
  if (!Array.isArray(addr) || addr[0] !== 'i32.add' || addr.length !== 3) return
  const kb = word(addr[2]), ka = kb === null ? word(addr[1]) : null, K = kb ?? ka
  if (K === null || K < 0 || offset + K > 0xFFFFFFFF) return
  const memarg = offset + K ? [`offset=${offset + K}`] : []
  if (align) memarg.push(align)
  n.splice(1, k, ...memarg, kb !== null ? addr[1] : addr[2])
}
export function refoldMemargs(node) {
  walkAst(node, { exit: n => { if (typeof n[0] === 'string' && MEMOP.test(n[0])) foldMemarg(n, true) } })
}
// The v128 accesses the lane lift makes after fusedRewrite's walk.
export function foldV128Memargs(node) {
  walkAst(node, { exit: n => { if (n[0] === 'v128.load' || n[0] === 'v128.store') foldMemarg(n) } })
}

/** Speed-tier: inline `$__ptr_offset`'s own loop-free body (mask+tag test, then
 *  followForwardingWat's bounds/sentinel check) at each surviving call site —
 *  the cold relocation-chase call ($__ptr_offset_fwd, the only loop) stays
 *  out-of-line. Trades bytes/site for the self-compile kernel's dominant helper
 *  call by call count — every NaN-box deref is an out-of-line call, kept a
 *  real function by the forwarding branch.
 *
 *  Deliberately its OWN late pass, not folded into fusedRewrite's earlier walk
 *  (where a first version lived): unswitchTypedParamLoop's polymorphic-store
 *  recognizer pattern-matches the RAW `(call $__ptr_offset …)` shape to prove a
 *  Float64Array param loop safe to unswitch + SIMD-lift. Inlining eagerly
 *  erased that shape before the unswitch ran and silently cost a whole
 *  scalar→SIMD loop lift to save a handful of call frames (caught by
 *  test/unswitch-typed-param.js). Running here — after unswitchTypedParamLoop
 *  and vectorizeLaneLocal have had their pick — inlines whatever calls remain,
 *  still the large majority of sites (hoistInvariantPtrOffset/hoistInvariantLoop
 *  already collapsed same-argument repeats to one call each, earlier in 'pre').
 *
 *  `off` must survive past the tag-test branch (it's the return value on BOTH
 *  the forwarding and non-forwarding arms), hence the i32 scratch + wrapping
 *  value-block — the same `['block', ['result', ty], …]` shape the EMITTER
 *  already uses pervasively (module/array.js etc.) for multi-statement f64/i32
 *  expressions, just built by the optimizer instead. */
export function inlinePtrOffsetFastPass(fn) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  // A function past its growth budget keeps the calls (src/growth.js): a
  // splice at every site of a large one is kilobytes of copies of one body.
  if (irSize(fn) > IR_FULL) return
  // Skip $__ptr_offset's own body and its cold chase — they ARE the helper.
  const name = typeof fn[1] === 'string' ? fn[1] : null
  if (name && name.startsWith('$__ptr_')) return
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return
  const newDecls = []
  // `$__poff<N>` — NOT `$__inl<N>...`, which is watr's OWN reserved namespace
  // for its multi-caller function inliner (cfg.inlineFns → watr `inline`
  // option, watr-tail.js, active at this same speed tier): sharing it produced
  // a real `Duplicate local` assembler error when watr's inliner and this pass
  // independently picked the same index. `__poffb<N>` is the i64 bits tee (only
  // needed when the pointer expression isn't cheap to duplicate); `__poff<N>`
  // is the i32 offset scratch. Continue numbering past any this function
  // already has (defensive — this pass runs once per function today, but
  // matches the collision-avoidance convention fusedRewrite's own scratch
  // allocator uses).
  let bN = 0, oN = 0
  for (let i = 2; i < fn.length; i++) {
    const d = fn[i]
    if (Array.isArray(d) && d[0] === 'local' && typeof d[1] === 'string') {
      const mb = d[1].match(/^\$__poffb(\d+)$/)
      if (mb) bN = Math.max(bN, +mb[1] + 1)
      const mo = d[1].match(/^\$__poff(\d+)$/)
      if (mo) oN = Math.max(oN, +mo[1] + 1)
    }
  }
  const freshI64 = () => { const n = `$__poffb${bN++}`; newDecls.push(['local', n, 'i64']); return n }
  const freshI32 = () => { const n = `$__poff${oN++}`; newDecls.push(['local', n, 'i32']); return n }
  const cheapPtr = (n) => Array.isArray(n) &&
    (n[0] === 'local.get' || n[0] === 'global.get' ||
      (n[0] === 'i64.reinterpret_f64' && Array.isArray(n[1]) &&
        (n[1][0] === 'local.get' || n[1][0] === 'global.get')))
  const walk = (node) => {
    if (!Array.isArray(node)) return node
    for (let i = 0; i < node.length; i++) { const c = node[i]; if (Array.isArray(c)) node[i] = walk(c) }
    if (node[0] === 'call' && node[1] === '$__ptr_offset' && node.length === 3) {
      const X = node[2]
      let bitsA = X, bitsB = X
      if (!cheapPtr(X)) {
        const t = freshI64()
        bitsA = ['local.tee', t, X]
        bitsB = ['local.get', t]
      }
      const off = freshI32()
      const offGet = ['local.get', off]
      return ['block', ['result', 'i32'],
        ['local.set', off, ['i32.wrap_i64', ['i64.and', bitsA, ['i64.const', LAYOUT.OFFSET_MASK]]]],
        ['if', ['result', 'i32'],
          ['i32.and',
            ['i32.shl', ['i32.const', 1],
              ['i32.and', ['i32.wrap_i64', ['i64.shr_u', bitsB, ['i64.const', LAYOUT.TAG_SHIFT]]], ['i32.const', LAYOUT.TAG_MASK]]],
            ['i32.const', FORWARDING_MASK]],
          ['then',
            ['if', ['result', 'i32'],
              ['i32.and',
                ['i32.ge_u', offGet, ['i32.const', 8]],
                ['i64.le_u', ['i64.extend_i32_u', offGet], ['global.get', '$__heap_end64']]],
              ['then',
                ['if', ['result', 'i32'],
                  ['i32.eq', ['i32.load', ['i32.sub', offGet, ['i32.const', 4]]], ['i32.const', -1]],
                  ['then', ['call', '$__ptr_offset_fwd', offGet]],
                  ['else', offGet]]],
              ['else', offGet]]],
          ['else', offGet]]]
    }
    return node
  }
  for (let i = bodyStart; i < fn.length; i++) fn[i] = walk(fn[i])
  if (newDecls.length) fn.splice(bodyStart, 0, ...newDecls)
}

// Fused bottom-up walk applying three orthogonal pattern sets at each node:
//   inlinePtrType  — call $__ptr_type / __ptr_aux / __is_nullish / __is_null
//                    (skipped inside $__ptr_*/__is_* helper bodies themselves)
//   peephole       — rebox/unbox round-trips: i64.reinterpret_f64 / f64.reinterpret_i64 /
//                    i32.wrap_i64 over (i64.extend_i32_u/_s X) or (i64.or HIGH_ONLY extend X)
//   foldMemarg     — (load/store (i32.add base (i32.const N)) …) → (load/store offset=N base …)
// They discriminate on node[0] and don't overlap, so one visit suffices for all three.
// `links` maps an emitted loop's block to the facts the emitter proved of it
// (ctx.plans.loweringLinks, src/ir/control.js): a counter's hull bounds a float
// accumulator's steps.
export function fusedRewrite(fn, bigint = false, inlineTruthy = true, links = null, flowOnce = false) {
  if (!Array.isArray(fn) || fn[0] !== 'func') {
    if (Array.isArray(fn)) {
      for (let i = 0; i < fn.length; i++) {
        const c = fn[i]
        if (Array.isArray(c)) fn[i] = walkRewrite(c, true, null, null, null, bigint, inlineTruthy)
      }
    }
    return
  }
  // Skip __ptr_*/is_* bodies for inline pattern (they ARE the helpers).
  const name = typeof fn[1] === 'string' ? fn[1] : null
  const skipInline = !!(name && (name.startsWith('$__ptr_') || name === '$__is_nullish' || name === '$__is_truthy' || name === '$__is_null'))
  const bodyStart = findBodyStart(fn)
  // i64 scratch allocator for the literal-eq inline: any-shaped operand is
  // tee'd once instead of duplicated. Decls splice in after the walk.
  const newDecls = []
  // pre+post phases both run this pass — continue numbering past any scratch
  // locals the earlier phase already declared, or the decls collide.
  let scratchN = 0
  const params = new Set(), floatLocals = new Set(), floats = new Set()
  for (let i = 2; i < bodyStart; i++) {
    const d = fn[i]
    if (!Array.isArray(d)) continue
    if ((d[0] === 'param' || d[0] === 'local') && d[2] === 'f64') floats.add(d[1])
    if (d[0] === 'param' && typeof d[1] === 'string') params.add(d[1])
    if (d[0] === 'local' && d[2] === 'f64') floatLocals.add(d[1])
    if (Array.isArray(d) && d[0] === 'local' && typeof d[1] === 'string') {
      const m = d[1].match(/^\$__eq[tf](\d+)$/)
      if (m) scratchN = Math.max(scratchN, +m[1] + 1)
    }
  }
  const freshI64 = () => { const n = `$__eqt${scratchN++}`; newDecls.push(['local', n, 'i64']); return n }
  const freshF64 = () => { const n = `$__eqf${scratchN++}`; newDecls.push(['local', n, 'f64']); return n }
  // Single-textual-def locals → their defining value node, so the trunc_sat range fold (below)
  // can see through the temps inlining introduces when proving an index/packed value fits i32.
  // Multi-def locals need a separate all-writes bound; they cannot resolve to one
  // defining expression. PARAMS are excluded outright: a param carries an
  // IMPLICIT entry def the textual scan can't see, and it is the one local class whose pre-write
  // value is externally controlled — `f = (p) => { use(1 >>> Math.abs(p)); p = 0 }` resolved p→0,
  // claimed range [0,0], and the collapsed bare trunc_sat saturated an incoming -Infinity to a
  // 31-lane shift (ToUint32(∞) is 0; the fuzzer's seed-6465 miscompile). Non-param pre-def reads
  // can only be the zero/undef-NaN init, and trunc_sat maps BOTH exactly as ToInt32 does, so the
  // textual rule stays sound for every other local. Pure read of the IR — value-preserving
  // rewrites during this same walk keep the captured def's RANGE intact, so a lazily-built map
  // stays sound. Built on first query only.
  let defVal, defs, bounds, owners, numericLocals
  const get = (name, recurrence = false) => {
    // A parameter has an unknown entry definition regardless of later stores.
    if (params.has(name)) return null
    if (defVal === undefined) {
      defVal = new Map(); defs = new Map(); bounds = new Map(); owners = new Map()
      numericLocals = false
      // Keep only statement ancestry, alongside the existing write census.
      // Expression operands cannot supply a dominating statement initializer.
      const scan = (n, parent = null, index = -1, scope = null, loop = null) => {
        if (!Array.isArray(n)) return
        const op = n[0]
        if (op === 'func' || op === 'block' || op === 'loop' || op === 'then' || op === 'else')
          scope = { node: n, parent: scope, index: scope?.node === parent ? index : -1 }
        if (op === 'loop') loop = scope
        if ((op === 'local.get' || op === 'local.set' || op === 'local.tee') && typeof n[1] !== 'string') numericLocals = true
        if (op === 'local.set' || op === 'local.tee') {
          let ws = defs.get(n[1]); if (!ws) defs.set(n[1], ws = [])
          ws.push(n)
          if (floatLocals.has(n[1])) owners.set(n, owners.has(n) ? null : loop)
        }
        for (let i = 1; i < n.length; i++) scan(n[i], n, i, scope, loop)
      }
      scan(fn)
      // A set the stack feeds (a multi-value result taken apart) names no defining value.
      for (const [k, ws] of defs) if (ws.length === 1 && !params.has(k) && ws[0][2] !== undefined) defVal.set(k, ws[0][2])
    }
    if (defVal.has(name)) return defVal.get(name)
    if (!recurrence || numericLocals || !floatLocals.has(name)) return null
    // A write of another value bounds the local by its own range; one that
    // reads back through a local under enclosure is unknown while it is built.
    if (!bounds.has(name)) {
      bounds.set(name, null)
      bounds.set(name, boundedFloatLocal(name, defs.get(name), owners, params, links, v => f64Range(v, n => get(n, true), true)))
    }
    return bounds.get(name)
  }
  // A local's reads in the function as it stood before this walk.
  let readCount
  get.reads = name => {
    if (!readCount) {
      readCount = new Map()
      walkAst(fn, { enter: n => { if (n[0] === 'local.get') readCount.set(n[1], (readCount.get(n[1]) || 0) + 1) } })
    }
    return readCount.get(name) || 0
  }
  // Flow intervals for the range folds below, valid for this walk's tree only: the first
  // fold a read's interval could decide asks for them (optimize/int-range.js), and the
  // enclosures read before them are read again. A fold of an operand that reads no float
  // local or parameter reads no interval of one, through a definition or not. Where the
  // integer narrowing is off (`flowOnce`, level 1: the configuration the compiler is built
  // in, which frees nothing within a compile), the intervals take one walk, a loop's head
  // knowing nothing of what the loop writes.
  let flowing = false
  const readsFloat = n => Array.isArray(n) && (n[0] === 'local.get' && floats.has(n[1]) || n.some(readsFloat))
  get.flow = x => {
    if (flowing || !readsFloat(x)) return false
    flowing = true
    tagFlowRanges(fn, bodyStart, flowOnce)
    bounds?.clear()
    return true
  }
  for (let i = bodyStart; i < fn.length; i++) {
    const c = fn[i]
    if (Array.isArray(c)) fn[i] = walkRewrite(c, !skipInline, freshI64, freshF64, get, bigint, inlineTruthy)
  }
  if (flowing) clearFlowRanges(fn)
  mergeByteStores(fn, bodyStart, get.reads)
  if (newDecls.length) fn.splice(bodyStart, 0, ...newDecls)
}

/** A reinterpreted load is the other type's load of the same eight bytes, and the
 *  low word of an i64 load is the i32 load at its address (little-endian): a plain
 *  array's pointer element (`coefs[j]`, `state[j]` of a filter cascade) loads into
 *  an integer register, not through a float one and a move. After the loop
 *  specializer, whose copies read a hit element bare. (The casts of a load are the
 *  table's LOADS, optimize/rules.js.) */
export function foldLoadCasts(fn) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  const bodyStart = findBodyStart(fn)
  // An f64 local every write of which is a load and every read of which takes its bits
  // (`i64.reinterpret_f64`) holds them as an i64: each write loads the i64, each read is
  // the local. (A local written from anything else keeps its float and its reads: the
  // NaN-box tests that read `(i64.reinterpret_f64 (local.get $x))` fold in that form.)
  const f64 = new Set(), bitsOnly = new Map()
  for (let i = 2; i < bodyStart; i++) if (Array.isArray(fn[i]) && fn[i][0] === 'local' && fn[i][2] === 'f64') f64.add(fn[i][1])
  const loaded = (v) => Array.isArray(v) && (v[0] === 'f64.load' || v[0] === 'f64.reinterpret_i64' ||
    v[0] === 'block' && Array.isArray(v[1]) && v[1][0] === 'result' && v.length > 2 && loaded(v[v.length - 1]))
  let flat = false
  const scan = (n, parent) => {
    if (!Array.isArray(n)) { if (n === 'local.get' || n === 'local.set' || n === 'local.tee') flat = true; return }
    // (a write of a value on the stack, a catch's payload: its type is the stack's)
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length < 3) flat = true
    if ((n[0] === 'local.get' || n[0] === 'local.tee') && f64.has(n[1])) bitsOnly.set(n[1], (bitsOnly.get(n[1]) ?? true) && parent?.[0] === 'i64.reinterpret_f64')
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && f64.has(n[1]) && !loaded(n[2])) bitsOnly.set(n[1], false)
    if (n[0] === 'local.set' && f64.has(n[1]) && !bitsOnly.has(n[1])) bitsOnly.set(n[1], true)
    for (let i = 1; i < n.length; i++) scan(n[i], n)
  }
  for (let i = bodyStart; i < fn.length; i++) scan(fn[i], null)
  // (a flat local access is out of the walk's view: none is retyped then)
  const retyped = new Set(flat ? [] : [...bitsOnly].filter(([, only]) => only).map(([name]) => name))
  // a cast of a value: into a load (the table's rows, optimize/rules.js), through a block's result
  const cast = (op, v) => {
    const n = [op, v]
    if (!Array.isArray(v)) return n
    const r = rewriteBy(LOADS, n)
    if (r !== null) return r
    const type = op === 'i64.reinterpret_f64' ? 'i64' : op === 'f64.reinterpret_i64' ? 'f64' : 'i32'
    if (v[0] === 'block' && Array.isArray(v[1]) && v[1][0] === 'result' && v.length > 2) return ['block', ['result', type], ...v.slice(2, -1), cast(op, v[v.length - 1])]
    return n
  }
  // (a node two parents share is rewritten once: its parents read the one result)
  const done = new WeakMap()
  const walk = (n) => {
    if (!Array.isArray(n)) return n
    if (done.has(n)) return done.get(n)
    for (let i = 1; i < n.length; i++) n[i] = walk(n[i])
    const r = rewrite(n)
    done.set(n, r); done.set(r, r)
    return r
  }
  const rewrite = (n) => {
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && retyped.has(n[1])) return [n[0], n[1], cast('i64.reinterpret_f64', n[2])]
    if (n.length !== 2) return n
    if (n[0] === 'i64.reinterpret_f64' && Array.isArray(n[1]) && (n[1][0] === 'local.get' || n[1][0] === 'local.tee') && retyped.has(n[1][1])) return n[1]
    if (n[0] === 'i64.reinterpret_f64' || n[0] === 'f64.reinterpret_i64' || n[0] === 'i32.wrap_i64') {
      const c = cast(n[0], n[1])
      return c[0] === n[0] && c[1] === n[1] ? n : c
    }
    return n
  }
  for (let i = bodyStart; i < fn.length; i++) fn[i] = walk(fn[i])
  for (let i = 2; i < bodyStart; i++) if (Array.isArray(fn[i]) && fn[i][0] === 'local' && retyped.has(fn[i][1])) fn[i] = ['local', fn[i][1], 'i64']
}

/** An i32 local every write of which truncates a number that is a word exactly
 *  (emit's mark `wordOf`: a field of a schema whose every write is one, an
 *  element of a dense array of words) and every read of which is converted
 *  back holds the number: each write is the number, each read the local. The
 *  word paid a truncation a write and a conversion a read where no integer
 *  reads it (`const p = rows[i]; xs[i] = p.x + p.y * 0.25`, y a field of
 *  integers). Before any pass that rebuilds a subtree: the mark is on emit's
 *  node, and holds only while the node truncates the operand it was made with. */
export function holdWordNumbers(fn) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  const bodyStart = findBodyStart(fn)
  // an i32 local, and whether a write of it was met; dropped at an access the number does not serve
  const words = new Map()
  for (let i = 2; i < bodyStart; i++) if (Array.isArray(fn[i]) && fn[i][0] === 'local' && fn[i][2] === 'i32') words.set(fn[i][1], false)
  if (!words.size) return
  // (the truncation as emit writes it: the 32-bit one, or below level 2 the low word of the 64-bit one, ir/numeric.js memoryWord)
  const exact = (v) => Array.isArray(v) && v.wordOf != null && v.length === 2 && (v[0] === 'i32.trunc_sat_f64_s' ? v.wordOf === v[1]
    : v[0] === 'i32.wrap_i64' && Array.isArray(v[1]) && v[1][0] === 'i64.trunc_sat_f64_s' && v[1].length === 2 && v.wordOf === v[1][1])
  let flat = false
  const scan = (n, parent) => {
    if (!Array.isArray(n)) { if (n === 'local.get' || n === 'local.set' || n === 'local.tee') flat = true; return }
    const op = n[0]
    if ((op === 'local.set' || op === 'local.tee') && n.length < 3) flat = true
    if ((op === 'local.get' || op === 'local.set' || op === 'local.tee') && words.has(n[1])) {
      // (a tee is a write and a read of what it wrote)
      if (op !== 'local.set' && parent?.[0] !== 'f64.convert_i32_s' || op !== 'local.get' && !exact(n[2])) words.delete(n[1])
      else if (op !== 'local.get') words.set(n[1], true)
    }
    for (let i = 1; i < n.length; i++) scan(n[i], n)
  }
  for (let i = bodyStart; i < fn.length; i++) scan(fn[i], null)
  let any = false
  for (const written of words.values()) any ||= written
  // (a flat local access is out of the walk's view: none is retyped then)
  if (flat || !any) return
  const held = (n) => Array.isArray(n) && words.get(n[1]) === true
  // (a node two parents share is rewritten once: its parents read the one result)
  const done = new WeakMap()
  const walk = (n) => {
    if (!Array.isArray(n)) return n
    if (done.has(n)) return done.get(n)
    for (let i = 1; i < n.length; i++) n[i] = walk(n[i])
    const r = (n[0] === 'local.set' || n[0] === 'local.tee') && held(n) ? [n[0], n[1], n[2][0] === 'i32.wrap_i64' ? n[2][1][1] : n[2][1]]
      : n[0] === 'f64.convert_i32_s' && held(n[1]) && (n[1][0] === 'local.get' || n[1][0] === 'local.tee') ? n[1][0] === 'local.get' ? ['local.get', n[1][1]] : n[1]
      : n
    done.set(n, r); done.set(r, r)
    return r
  }
  for (let i = bodyStart; i < fn.length; i++) fn[i] = walk(fn[i])
  for (let i = 2; i < bodyStart; i++) if (held(fn[i]) && fn[i][0] === 'local') fn[i] = ['local', fn[i][1], 'f64']
}

/** The exact conversions no range proof folded (`call $__to_int32 X`, left by
 *  the walk above and read by the lane lift in that form) convert inline where
 *  the i64 truncation is exact, every finite |x| < 2^63 (NaN saturates to
 *  ToInt32's zero), and call the kernel only for the infinities and the values
 *  beyond, whose low word it recovers from the significand. A property a typed
 *  array may carry leaves such a value unbounded (`next[other]` with `other`
 *  possibly undefined). Runs after the lift. */
export function lowerToInt32Tails(fn) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return
  const bodyStart = findBodyStart(fn)
  const decls = []
  let n = 0
  for (let i = 2; i < bodyStart; i++) {
    const m = Array.isArray(fn[i]) && (fn[i][0] === 'local' || fn[i][0] === 'param') && typeof fn[i][1] === 'string' && fn[i][1].match(/^\$__ti(\d+)$/)
    if (m) n = Math.max(n, +m[1] + 1)
  }
  const lower = node => {
    if (!Array.isArray(node)) return node
    // The emitter already supplies this guard. Lower nested conversions in
    // its captured argument, leaving its cold fallback as one plain call.
    const held = guardedInt32Operand(node)
    if (held) {
      if (held[0] === 'local.tee') held[2] = lower(held[2])
      return node
    }
    for (let i = 1; i < node.length; i++) node[i] = lower(node[i])
    if (node[0] !== 'call' || node[1] !== '$__to_int32' || node.length !== 3) return node
    const x = node[2], leaf = Array.isArray(x) && x[0] === 'local.get'
    const t = leaf ? x[1] : `$__ti${n++}`
    if (!leaf) decls.push(['local', t, 'f64'])
    const first = leaf ? x : ['local.tee', t, x]
    return ['if', ['result', 'i32'], ['f64.ge', ['f64.abs', first], ['f64.const', TWO_63]],
      ['then', ['call', '$__to_int32', ['local.get', t]]],
      ['else', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', ['local.get', t]]]]]
  }
  for (let i = bodyStart; i < fn.length; i++) fn[i] = lower(fn[i])
  if (decls.length) fn.splice(bodyStart, 0, ...decls)
}

// All writes must be constants, values with a range of their own (`range`, NaN
// admitted: a checked element read), or finite constant increments. Counted loops
// can supply tighter bounds; otherwise rounded fixed points enclose every step.
// The count comes from the facts HIR proved for the loop (loopFacts, on its lowering
// link): a counter only its step moves stays within its hull, so the body runs at most
// ⌊(hi - lo) / step⌋ + 1 times per entry. Integer enclosures avoid assuming repeated floating addition equals N * step:
// rounding is monotone, and each integral bound + floor/ceil(step) is exact
// while its magnitude stays within 2^53. These are magnitude bounds, not an
// integer-value proof; the accumulator itself remains f64.
function boundedFloatLocal(name, writes, owners, params, links, range = null) {
  if (!writes) return null
  let lo = 0, hi = 0, steps
  const changes = (n, key) => {
    let found = false
    walkAst(n, { enter: x => { if ((x[0] === 'local.set' || x[0] === 'local.tee') && x[1] === key) found = true } })
    return found
  }
  const initial = (key, info) => {
    if (params.has(key)) return null
    for (let f = info; f.parent; f = f.parent) {
      if (f.index < 0) return null
      const p = f.parent.node
      // Crossing another loop would mistake its first entry for every entry.
      if (!['func', 'block', 'loop', 'then', 'else'].includes(p[0])) return null
      for (let j = f.index - 1; j >= 1; j--) {
        const s = p[j]
        if (!Array.isArray(s)) continue
        if (s[0] === 'local.set' && s[1] === key && /^(i32|f64)\.const$/.test(s[2]?.[0])) {
          const v = s[2][1]
          return typeof v === 'number' && Number.isFinite(v) ? v : null
        }
        if (changes(s, key)) return null
      }
      if (p[0] === 'loop') return null
    }
    return 0 // a non-parameter Wasm local's implicit entry value
  }
  // The ends a counted loop holds its one step of the local within, from the literal it enters at.
  const counted = (w, delta, trips) => {
    const info = owners.get(w)
    let valueWrites = 0
    walkAst(info.node, { enter: n => { if ((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === name) valueWrites++ } })
    if (valueWrites !== 1) return null
    const start = initial(name, info)
    if (start == null) return null
    const down = trips * Math.min(0, Math.floor(delta)), up = trips * Math.max(0, Math.ceil(delta))
    if (!Number.isSafeInteger(down) || !Number.isSafeInteger(up)) return null
    const low = Math.floor(start) + down, high = Math.ceil(start) + up
    return Number.isSafeInteger(low) && Number.isSafeInteger(high) ? [low, high] : null
  }
  for (const w of writes) {
    const v = w[2]
    // a value the stack feeds (a multi-value result taken apart): unbounded here
    if (v === undefined) return null
    if (v[0] === 'f64.const' && typeof v[1] === 'number' && Number.isFinite(v[1])) {
      lo = Math.min(lo, v[1]); hi = Math.max(hi, v[1]); continue
    }
    const op = v[0], a = v[1], b = v[2]
    const self = x => x?.[0] === 'local.get' && x[1] === name
    const c = self(a) ? b : op === 'f64.add' && self(b) ? a : null
    if ((op !== 'f64.add' && op !== 'f64.sub') || c?.[0] !== 'f64.const' || typeof c[1] !== 'number' || !Number.isFinite(c[1])) {
      const r = range ? range(v) : null
      if (!r) return null
      lo = Math.min(lo, r.lo); hi = Math.max(hi, r.hi)
      continue
    }
    const delta = (op === 'f64.sub' ? -1 : 1) * c[1]
    const block = owners.get(w)?.parent?.node
    const trips = block && links?.get(block)?.plan?.trips
    const ends = trips == null ? null : counted(w, delta, trips)
    if (ends) { lo = Math.min(lo, ends[0]); hi = Math.max(hi, ends[1]); continue }
    // Repeated finite additions eventually stop changing an f64. Choose
    // endpoints beyond the step's rounding threshold, then verify the
    // complete all-writes enclosure below. This bounds magnitude only;
    // it says nothing about integer storage or how many iterations run:
    // it holds for a counted loop the count does not bound too (one entered
    // at a value no literal names, or stepping the local twice).
    const end = delta === 0 ? 0 : 2 ** (Math.ceil(Math.log2(Math.abs(delta))) + 54)
    if (!Number.isFinite(end)) return null
    if (delta < 0) lo = Math.min(lo, -end)
    else hi = Math.max(hi, end)
    ;(steps ||= []).push(delta)
  }
  // Addition is monotone over finite f64 values. If both rounded endpoints
  // stay inside, every interior value does too, including under cancellation.
  if (steps) for (const delta of steps)
    if (!(lo + delta >= lo && lo + delta <= hi && hi + delta >= lo && hi + delta <= hi)) return null
  return { lo, hi }
}


// The parts of a store: its offset memarg, address and value.
const storeParts = n => {
  let i = 1, offset = 0
  for (; i < n.length && typeof n[i] === 'string'; i++) {
    if (n[i].startsWith('offset=')) offset = +n[i].slice(7)
    else if (!n[i].startsWith('align=')) return null
  }
  return n.length - i === 2 ? { offset, addr: n[i], value: n[i + 1] } : null
}
const unmask = (n, mask) => Array.isArray(n) && n[0] === 'i32.and' && n.length === 3 &&
  Array.isArray(n[2]) && n[2][0] === 'i32.const' && n[2][1] === mask ? n[1] : n
// An address as a pure base expression (keyed by its shape) plus a constant:
// `out + ((op + 1) << 0)` is base `(<< $op 0)` under `$out`, offset 1.
const addrKey = n => {
  if (!Array.isArray(n)) return null
  const op = n[0]
  if (op === 'i32.const') return typeof n[1] === 'number' ? { key: null, offset: n[1], reads: [] } : null
  if (op === 'local.get') return typeof n[1] === 'string' ? { key: n[1], offset: 0, reads: [n[1]] } : null
  if (op === 'i32.add' && n.length === 3) {
    const a = addrKey(n[1]), b = addrKey(n[2])
    if (!a || !b) return null
    const key = a.key && b.key ? `${a.key} ${b.key}` : a.key || b.key
    return { key, offset: a.offset + b.offset, reads: [...a.reads, ...b.reads] }
  }
  if ((op === 'i32.shl' || op === 'i32.mul') && n.length === 3 && Array.isArray(n[2]) && n[2][0] === 'i32.const' && typeof n[2][1] === 'number') {
    const a = addrKey(n[1]), c = n[2][1]
    if (!a) return null
    const scale = op === 'i32.shl' ? 2 ** (c & 31) : c
    return { key: a.key && `(${op} ${a.key} ${c})`, offset: a.offset * scale, reads: a.reads }
  }
  return null
}
// A store statement, plain or as the emitter's `(block (local.set $t V) (store … (local.get $t)))`.
const storeStmt = stmt => {
  if (!Array.isArray(stmt)) return null
  if (stmt[0] === 'block' && stmt.length === 3 && Array.isArray(stmt[1]) && stmt[1][0] === 'local.set' &&
      Array.isArray(stmt[2]) && typeof stmt[1][1] === 'string') {
    const parts = storeParts(stmt[2])
    if (!parts || !isLocalGetOf(parts.value, stmt[1][1])) return null
    return { node: stmt[2], parts: { ...parts, value: stmt[1][2] }, temp: stmt[1][1] }
  }
  const parts = storeParts(stmt)
  return parts ? { node: stmt, parts, temp: null } : null
}
const isLocalGetOf = (n, name) => Array.isArray(n) && n[0] === 'local.get' && n[1] === name
const localsOf = (n, out = []) => {
  if (!Array.isArray(n)) return out
  if (n[0] === 'local.get') out.push(n[1])
  else for (let i = 1; i < n.length; i++) localsOf(n[i], out)
  return out
}
// Byte `k` (of `width` bytes) of a word, as a store value: the word itself for
// k = 0, else the word shifted down by k bytes; a mask of the byte is idle. The word reads
// no memory, so evaluating it again between two stores reads what the first did.
// Returns the word expression, or null.
const wordByte = (value, width, k) => {
  const v = unmask(value, width === 1 ? 255 : 65535)
  if (k === 0) return quietScalar(v, false) ? v : null
  if (!Array.isArray(v) || (v[0] !== 'i32.shr_u' && v[0] !== 'i32.shr_s') || v.length !== 3) return null
  if (!Array.isArray(v[2]) || v[2][0] !== 'i32.const' || v[2][1] !== 8 * width * k) return null
  return quietScalar(v[1], false) ? v[1] : null
}

/** (i32.store8 A W) (i32.store8 offset=1 A (i32.shr_u W 8)) → (i32.store16 A W):
 *  consecutive stores of one word's bytes at consecutive addresses are the word's
 *  little-endian store, which Wasm memory defines. Two byte stores make a store16,
 *  four (or two halfword stores) a store32. The addresses share one pure base
 *  expression and differ by the byte position; the values read one word local,
 *  which a temp the emitter sets beside each store may carry. The first store
 *  keeps its address and value expressions, so their tees stay, and the later
 *  stores go, each with the temp only it read (`reads` counts a local's reads
 *  in the function). The memory is the same where neither traps (the relation
 *  AFTER_TRAP, optimize/rules.js): where a later byte lies past memory the bytes
 *  before it were written and the wide store writes none. A store jz emits
 *  addresses its object inside memory and does not trap (test/rules-population.js
 *  writes past either end of arrays at every level). */
function mergeByteStores(list, start, reads) {
  for (let i = start; i < list.length; i++) {
    const first = storeStmt(list[i])
    if (!first || (first.node[0] !== 'i32.store8' && first.node[0] !== 'i32.store16')) continue
    const width = first.node[0] === 'i32.store8' ? 1 : 2, kind = first.node[0]
    const head = addrKey(first.parts.addr), word = wordByte(first.parts.value, width, 0)
    if (!head || !head.key || !word) continue
    const mask = width === 1 ? 255 : 65535
    // The locals the later stores re-evaluate: no temp of theirs may write one.
    const fixed = new Set([...head.reads, ...localsOf(word)])
    let run = 1
    while (run < 4 / width && i + run < list.length) {
      const next = storeStmt(list[i + run])
      if (!next || next.node[0] !== kind || (next.temp && fixed.has(next.temp))) break
      const a = addrKey(next.parts.addr)
      if (!a || a.key !== head.key || a.offset + next.parts.offset !== head.offset + first.parts.offset + run * width) break
      const w = wordByte(next.parts.value, width, run)
      if (!w || !nodeEqual(w, word)) break
      run++
    }
    const bytes = run * width
    if (bytes !== 2 && bytes !== 4) continue
    const merged = [bytes === 2 ? 'i32.store16' : 'i32.store']
    if (first.parts.offset) merged.push(`offset=${first.parts.offset}`)
    merged.push(first.parts.addr, unmask(first.parts.value, mask))
    // A temp read once was read by its store alone: its set goes with the store.
    const rest = []
    for (let k = 1; k < run; k++) { const s = list[i + k]; if (s[0] === 'block' && reads(s[1][1]) !== 1) rest.push(s[1]) }
    if (first.temp && reads(first.temp) === 1) list[i] = merged
    else if (first.temp) list[i][2] = merged
    else list[i] = merged
    list.splice(i + 1, run - 1, ...rest)
  }
}

// Two tests of one word against the ends of a range, in one conjunction:
// `x >= A & x <= B` (A <= B) is `x - A <=u B - A`: subtracting A moves the range to
// start at zero, and a word below it wraps past every such bound unsigned. From
// zero it is `x <u B + 1`. The tests may sit anywhere in a chain of `i32.and`s (the
// conjunction of a bounds check `x >= 0 && x < W && y >= 0 && y < H`): the pair
// becomes one test where its first stood. Null when no pair is found.
const I32_MAX = 2147483647, I32_MIN = -2147483648
const constI32 = (n) => Array.isArray(n) && n[0] === 'i32.const' && Number.isInteger(Number(n[1])) ? Number(n[1]) | 0 : null
const sameWord = (a, b) => Array.isArray(a) && Array.isArray(b) && a[0] === 'local.get' && b[0] === 'local.get' && a[1] === b[1] && a.length === 2 && b.length === 2
/** `x >= A` (as x >= A, x > A-1, A <= x, A-1 < x): [x, A], or null. */
const atLeast = (t) => {
  if (!Array.isArray(t) || t.length !== 3) return null
  const c1 = constI32(t[1]), c2 = constI32(t[2])
  if (t[0] === 'i32.ge_s' && c2 != null) return [t[1], c2]
  if (t[0] === 'i32.gt_s' && c2 != null && c2 < I32_MAX) return [t[1], c2 + 1]
  if (t[0] === 'i32.le_s' && c1 != null) return [t[2], c1]
  if (t[0] === 'i32.lt_s' && c1 != null && c1 < I32_MAX) return [t[2], c1 + 1]
  return null
}
/** `x <= B` (as x <= B, x < B+1, B >= x, B+1 > x): [x, B], or null. */
const atMost = (t) => {
  if (!Array.isArray(t) || t.length !== 3) return null
  const c1 = constI32(t[1]), c2 = constI32(t[2])
  if (t[0] === 'i32.le_s' && c2 != null) return [t[1], c2]
  if (t[0] === 'i32.lt_s' && c2 != null && c2 > I32_MIN) return [t[1], c2 - 1]
  if (t[0] === 'i32.ge_s' && c1 != null) return [t[2], c1]
  if (t[0] === 'i32.gt_s' && c1 != null && c1 > I32_MIN) return [t[2], c1 - 1]
  return null
}
/** The test that `x` lies in [lo, hi], one comparison. */
const inRange = (x, lo, hi) => lo === 0 ? ['i32.lt_u', x, ['i32.const', (hi + 1) | 0]]
  : ['i32.le_u', ['i32.sub', x, ['i32.const', lo]], ['i32.const', (hi - lo) | 0]]
function foldRangeChecks(node) {
  const terms = []
  const flat = (n) => { if (Array.isArray(n) && n[0] === 'i32.and' && n.length === 3) { flat(n[1]); flat(n[2]) } else terms.push(n) }
  flat(node)
  let did = false
  for (let i = 0; i < terms.length; i++) {
    const lo = atLeast(terms[i])
    if (!lo) continue
    for (let j = 0; j < terms.length; j++) {
      const hi = j !== i && atMost(terms[j])
      if (!hi || !sameWord(lo[0], hi[0]) || lo[1] > hi[1]) continue
      terms[i] = inRange(lo[0], lo[1], hi[1])
      terms.splice(j, 1)
      if (j < i) i--
      did = true
      break
    }
  }
  return did ? terms.reduce((a, b) => ['i32.and', a, b]) : null
}

// Two ranges of one word a bit apart, in one disjunction: `x in [A, B] | x in [A + k,
// B + k]` with k a power of two and bit k clear across [A, B] (the letters of either
// case, `[65, 90] | [97, 122]`, k = 32) is `(x | k) in [A + k, B + k]`: a word with
// bit k set is itself, one with it clear moves up by k, onto the second range from
// the first. The tests are the folded range tests above, anywhere in a chain of
// `i32.or`s; the pair becomes one test where its first stood. Null when no pair is found.
/** `x in [lo, hi]` as folded (x <u C, x - A <=u W), A >= 0: [x, lo, hi], or null. */
const rangeTest = (t) => {
  if (!Array.isArray(t) || t.length !== 3) return null
  const c = constI32(t[2])
  if (c == null || c < 0) return null
  if (t[0] === 'i32.lt_u' && c > 0 && Array.isArray(t[1]) && t[1][0] === 'local.get') return [t[1], 0, c - 1]
  if (t[0] === 'i32.le_u' && Array.isArray(t[1]) && t[1][0] === 'i32.sub' && t[1].length === 3) {
    const a = constI32(t[1][2])
    if (a != null && a >= 0 && a + c <= I32_MAX && Array.isArray(t[1][1]) && t[1][1][0] === 'local.get') return [t[1][1], a, a + c]
  }
  return null
}
function foldRangeUnions(node) {
  const terms = []
  const flat = (n) => { if (Array.isArray(n) && n[0] === 'i32.or' && n.length === 3) { flat(n[1]); flat(n[2]) } else terms.push(n) }
  flat(node)
  let did = false
  for (let i = 0; i < terms.length; i++) {
    const a = rangeTest(terms[i])
    if (!a) continue
    for (let j = 0; j < terms.length; j++) {
      const b = j !== i && rangeTest(terms[j])
      if (!b || !sameWord(a[0], b[0])) continue
      const [lo, hi] = a[1] < b[1] ? [a, b] : [b, a], k = hi[1] - lo[1]
      // (bit k clear across the lower range: its ends agree on every bit from k up, and bit k is clear)
      if (hi[2] - hi[1] !== lo[2] - lo[1] || k <= 0 || (k & (k - 1)) || (lo[1] & k) || Math.floor(lo[1] / k) !== Math.floor(lo[2] / k)) continue
      terms[i] = ['i32.le_u', ['i32.sub', ['i32.or', a[0], ['i32.const', k]], ['i32.const', hi[1]]], ['i32.const', hi[2] - hi[1]]]
      terms.splice(j, 1)
      if (j < i) i--
      did = true
      break
    }
  }
  return did ? terms.reduce((x, y) => ['i32.or', x, y]) : null
}

// (a range a truncation through i64 takes exactly: finite and below 2^63)
const below63 = r => !!r && r.lo > -TWO_63 && r.hi < TWO_63

function walkRewrite(node, doInline, freshI64, freshF64, get, bigint, inlineTruthy) {
  if (!Array.isArray(node)) return node
  for (let i = 0; i < node.length; i++) {
    const c = node[i]
    if (Array.isArray(c)) node[i] = walkRewrite(c, doInline, freshI64, freshF64, get, bigint, inlineTruthy)
  }
  const op = node[0]

  // Generic-equality bit-eq fast path: $__eq's own first branch hoisted to the
  // site when both args duplicate cheaply (local.get / reinterpret of one).
  // Identical bits ⇒ equal-unless-canonical-NaN; static-literal dedup + SSO +
  // slice interning make the hit dominant in tree-walking code (tag compares),
  // so most sites skip the call. The else arm keeps the original call.
  if (doInline && op === 'call' && (node[1] === '$__eq' || node[1] === '$__str_eq')
      && node.length === 4 && !node._eqFast) {
    const cheap = (n) => Array.isArray(n) &&
      (n[0] === 'local.get' ||
        (n[0] === 'i64.reinterpret_f64' && Array.isArray(n[1]) && n[1][0] === 'local.get'))
    // i64.const whose bits decode to a CANONICAL interned string (STRING tag,
    // INTERN_BIT set, SSO/SLICE clear) — i.e. a static-literal operand.
    const internedLit = (n) => {
      // (i64.const 0x…) or its f64-carrier form (i64.reinterpret_f64 (f64.const nan:0x…))
      let tok = null
      if (Array.isArray(n) && n[0] === 'i64.const') tok = n[1]
      else if (Array.isArray(n) && n[0] === 'i64.reinterpret_f64' && Array.isArray(n[1])
        && n[1][0] === 'f64.const' && typeof n[1][1] === 'string' && n[1][1].startsWith('nan:'))
        tok = n[1][1].slice(4)
      if (tok == null) return false
      let v
      try { v = BigInt(tok) } catch { return false }
      if (v < 0n) v += 1n << 64n
      if (((v >> 47n) & 0xFn) !== 4n) return false
      return ((v >> 32n) & 0x6001n) === BigInt(STR_INTERN_BIT)
    }
    // Literal-vs-X inline: bit-eq → 1; X carrying the canonical aux pattern →
    // 0 (only a canonical string can content-equal a canonical literal, and
    // canonicals are deduped; every NON-string kind is ≠ a string under ===
    // as well, so answering 0 on the pattern is sound for ANY value). Slices,
    // SSO, fresh heap strings and NaN fall through to the call. This is what
    // makes `op === 'literal'` dispatch ladders cost ~3 ops per rung instead
    // of a helper call — the V8 interned-pointer-compare equivalent.
    const a = node[2], b = node[3]
    const lit = internedLit(b) ? b : internedLit(a) ? a : null
    const x = lit === b ? a : b
    if (lit && (cheap(x) || freshI64)) {
      node._eqFast = true
      // Cheap operands duplicate; anything else evaluates ONCE into an i64
      // scratch (tee in the first use), so the inline applies to un-hoisted
      // shapes like `node[0] === 'lit'` too.
      let first = x, reuse = x
      if (!cheap(x)) {
        const t = freshI64()
        first = ['local.tee', t, x]
        reuse = ['local.get', t]
        node[2] = lit === b ? reuse : lit
        node[3] = lit === b ? lit : reuse
      }
      const auxPat = ['i32.eq',
        ['i32.and', ['i32.wrap_i64', ['i64.shr_u', reuse, ['i64.const', 32]]], ['i32.const', 0x6001]],
        ['i32.const', STR_INTERN_BIT]]
      return ['if', ['result', 'i32'],
        ['i64.eq', first, lit],
        ['then', ['i32.const', 1]],
        ['else', ['if', ['result', 'i32'], auxPat,
          ['then', ['i32.const', 0]],
          ['else', node]]]]
    }
    if (node[1] === '$__eq' && cheap(a) && cheap(b)) {
      node._eqFast = true   // pre+post phases both run this walk — wrap once
      return ['if', ['result', 'i32'],
        ['i64.eq', a, b],
        ['then', ['i32.eqz', numberNanIR(['f64.reinterpret_i64', a])]],
        ['else', node]]
    }
  }

  // The table's rows (optimize/rules.js), the runtime's tag tests outside their own bodies.
  const r = rewriteBy(WALK, node) ?? (doInline ? rewriteBy(HELPERS, node) : null)
  if (r !== null) return r

  // The shared runtime truthiness predicate, inline.
  if (doInline && inlineTruthy && op === 'call' && node[1] === '$__is_truthy' && node.length === 3 &&
      Array.isArray(node[2]) && node[2][0] === 'i64.reinterpret_f64' && Array.isArray(node[2][1])) {
    let ref = node[2][1]
    if (ref[0] !== 'local.get' && ref[0] !== 'local.tee') {
      if (!freshF64) return node
      ref = ['local.tee', freshF64(), ref]
    }
    return valueTruthyIR(ref, bigint)
  }

  // The early SIMD preparation and final optimizer share exact cast rules.
  const cast = simplifyCast(node)
  if (cast) return cast
  // Rep-specific folds (NaN-box layout-aware reinterpret/wrap simplifications under
  // the nanbox preset). Each rep owns the rules depending on its carrier layout.
  if (op === 'i32.wrap_i64') {
    const repFold = nanboxF64.peephole(node)
    if (repFold != null) return repFold
  }
  // Push ToInt32 through integer expressions and conditionals. The universal value model
  // computes integer `+`/`-` and `?:` in f64, then ToInt32-clamps — emitting
  //   (select (i32.wrap_i64 (i64.trunc_sat_f64_s [local.tee T] X)) FALLBACK COND)
  // whose three arms all compute ToInt32(X). When X is an integer-valued f64 expression,
  // ToInt32(X) == its i32 form (exact); and ToInt32 distributes through a conditional:
  //   ToInt32(if C A B) == if(result i32) C ToInt32(A) ToInt32(B).
  // Folding here drops the f64 round-trip AND turns int `s += a[i]` reductions and
  // `a[i] = cond ? … : …` conditional maps into pure i32 the vectorizer lifts (i32x4.add /
  // i32x4 bitselect). FALLBACK/COND (which recompute the same ToInt32 from T) are dropped.
  if (op === 'select' && node.length === 4) {
    const v = node[1]
    if (Array.isArray(v) && v[0] === 'i32.wrap_i64' && Array.isArray(v[1]) && v[1][0] === 'i64.trunc_sat_f64_s' && v[1].length === 2) {
      let inner = v[1][1]
      const conversion = int32Operand(node)
      const cond = node[3], read = cond?.[1]?.[1]
      const present = node[2]?.[0] === 'i32.const' && node[2][1] === -1 &&
        cond?.[0] === 'i64.ne' && cond[1]?.[0] === 'i64.reinterpret_f64' &&
        read?.[0] === 'local.get' && (inner[0] === 'local.get' || inner[0] === 'local.tee') && read[1] === inner[1] &&
        cond[2]?.[0] === 'i64.const' && cond[2][1] === UNDEF_BITS
      if (!conversion && !present) return node
      if (Array.isArray(inner) && inner[0] === 'local.tee' && inner.length === 3) inner = inner[2]
      // ToInt32(integer-valued f64 expr) → its i32 form: covers (i32±i32)|0 sums AND the
      // conditional `?:` (toI32 distributes through `(if result f64)`, recursively).
      const i = conversion && narrowI32(inner, true)?.node
      if (i) return i
      // A finite value below 2^63 truncates exactly through i64 and its low
      // word is ToInt32 (mod 2^32); the guard serves only ±∞, NaN payloads
      // and |x| ≥ 2^63. The i64 form is the fast one too: V8's arm64
      // lowering of `i32.trunc_sat_f64_s` adds a float round-trip and range
      // checks (a 5e7-iteration micro: i64 wrap 294 ns, guarded 343, bare
      // i32 trunc_sat 446), so a proven range drops the guard and keeps i64.
      // (loop invariants only remove the guard, preserving the captured value)
      const fits = () => below63(f64Range(inner, get, !!conversion)) || !!conversion && !!get && below63(f64Range(inner, name => get(name, true), true))
      if (fits() || conversion && get?.flow(inner) && fits()) return v
    }
  }
  // The exact element-store conversion (toInt32's `call $__to_int32 X`) folds the
  // same two ways: an integer-valued X takes its i32 form; i32-range values
  // or NaN need one trunc_sat — both identical ToInt32 on every value.
  if (op === 'call' && node[1] === '$__to_int32' && node.length === 3) {
    const i = narrowI32(node[2], true)?.node
    if (i) return i
    const fits = () => below63(f64Range(node[2], get, true) || (get && f64Range(node[2], name => get(name, true), true)))
    if (fits() || get?.flow(node[2]) && fits()) return ['i32.wrap_i64', ['i64.trunc_sat_f64_s', node[2]]]
  }
  // The same conversion behind its inline fast path (toInt32 at the speed tiers):
  //   (if (result i32) (f64.lt (f64.abs [local.tee T] X) 2^63) (then (wrap (trunc T))) (else (call $__to_int32 T)))
  // folds as the call does, over X: the guard serves only what the range rules out.
  const held = op === 'if' && guardedInt32Operand(node)
  if (held) {
    const x = Array.isArray(held) && held[0] === 'local.tee' && held.length === 3 ? held[2] : held
    const i = narrowI32(x, true)?.node
    if (i) return i
    if (below63(f64Range(x, get, true)) || get?.flow(x) && below63(f64Range(x, get, true))) return ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]]
  }
  // if→select for a value-producing f64 `if` with PURE arms: (if (result f64) COND (then A)
  // (else B)) → (select A B COND). This is the branchless `cmov` lowering LLVM/clang apply to
  // every `cond ? a : b` — it removes the conditional branch (and its misprediction cost on
  // data-unpredictable conditions) on the whole class of float sign/clamp/reflect ternaries.
  // The flagship: noise's gradient `(h & 1) === 0 ? x : -x` (8 per perlin × 5 octaves × 65k px).
  // SOUND: wasm `select` evaluates BOTH arms unconditionally, and `isPureIR` admits only
  // side-effect-free, non-trapping ops (no load/call, no trapping i32.div_s/rem_s) — so eager
  // evaluation never changes OBSERVABLE behavior; it is the exact predicate emit.js uses for the
  // same fold at emit time, now applied post-watr where the arms (e.g. `f64.neg (local.get $x)`)
  // are clean after canon-DCE. Gated to NOT fire when BOTH arms are i32-narrowable — those stay
  // an `if` for the ToInt32-through-if fold + the i32x4-bitselect conditional-map vectorizer
  // (don't steal the integer path). COST VETO: isPureIR admits f64.div/f64.sqrt too (non-trapping
  // but NOT cheap — 10-40+ cycle latency, often non-pipelined) — eagerly computing a div/sqrt arm
  // a predictable branch would have skipped can cost more than it saves (the synth ADSR's 4-way
  // ternary with three f64.div arms measured ~8% slower selected than branched). hasExpensiveOp
  // vetoes both arms recursively so a cascaded ternary (each level itself a nested select/if from
  // this same fold) can't hide the div/sqrt a few levels down.
  // `if (if (c) { s; 1 } else 0) b`, a test that says which arm ran: `if (c) { s; b }`.
  if (op === 'if' && node.length === 3 && Array.isArray(node[1]) && node[1][0] === 'if' && node[1].length === 5 && node[2]?.[0] === 'then') {
    const [, result, cond, on, off] = node[1], last = on?.[on.length - 1]
    if (result?.[0] === 'result' && result[1] === 'i32' && on?.[0] === 'then' && on.length > 1 && isConst(last) && last[1] !== 0 &&
        off?.[0] === 'else' && off.length === 2 && isConst(off[1]) && off[1][1] === 0)
      return ['if', cond, ['then', ...on.slice(1, -1), ...node[2].slice(1)]]
  }
  if (op === 'if' && node.length === 5 && Array.isArray(node[1]) && node[1][0] === 'result' && node[1][1] === 'f64'
      && Array.isArray(node[3]) && node[3][0] === 'then' && node[3].length === 2
      && Array.isArray(node[4]) && node[4][0] === 'else' && node[4].length === 2) {
    const a = node[3][1], b = node[4][1], cond = node[2]
    // The COND must also be pure: `if` evaluates cond FIRST then one arm, but wasm `select`
    // evaluates its arms BEFORE the cond. A short-circuit lowering like `a || b` =
    // `(if (result f64) is_truthy(local.tee $t a) (then get $t)(else b))` hides a `tee` in the
    // cond that the then-arm reads — reordering it after the arms reads $t stale. Requiring
    // isPureIR(cond) excludes every tee/call/short-circuit cond while admitting the pure
    // comparison conds of real float ternaries (noise's `(h & 1) === 0`). This SAME
    // isPureIR(cond) requirement also subsumes the sort-lane FLAG-construction veto
    // (ir.js dataDependentFlag): a cond containing a nested value-`if` (the &&/||
    // short-circuit shape a load-bearing clause forces) is never isPureIR — 'if' isn't in
    // PURE_OPS — so this fold already can't fire on that shape; no separate check needed
    // here (verified: emit.js's sibling `?:` select sites, which build `cond` once and
    // reuse it across multiple i32/i64/f64 branches, DO need the explicit
    // dataDependentFlag/selectCondOK gate because they don't run isPureIR(cond) at all).
    if (isPureIR(a) && isPureIR(b) && isPureIR(cond) && !hasExpensiveOp(a) && !hasExpensiveOp(b) &&
        !(narrowI32(a, true) && narrowI32(b, true))) return ['select', a, b, cond]
  }

  // Share the emitter's signedness proof; a later fold must not turn a
  // mixed signed/unsigned equality back into an equality of the raw bits.
  if (op === 'f64.eq' || op === 'f64.ne' || op === 'f64.lt' || op === 'f64.gt' || op === 'f64.le' || op === 'f64.ge') {
    const cmp = foldIntCompare(op.slice(4), node[1], node[2])
    if (cmp) return cmp
  }

  if (op === 'i32.and' && node.length === 3) { const r = foldRangeChecks(node); if (r) return r }
  if (op === 'i32.or' && node.length === 3) { const r = foldRangeUnions(node); if (r) return r }
  // (bytes read in their places: the wide read, optimize/byte-reads.js)
  if ((op === 'i32.or' || op === 'i32.add' || op === 'i32.xor') && node.length === 3) { const r = joinByteLoads(node); if (r) return r }

  // (load/store (i32.add base const) ...) → (load/store offset=N base ...): the memarg fold
  if (typeof op === 'string' && MEMOP.test(op)) foldMemarg(node)
  if (get && (op === 'block' || op === 'loop' || op === 'then' || op === 'else')) {
    let start = 1
    while (start < node.length && (typeof node[start] === 'string' || (Array.isArray(node[start]) && node[start][0] === 'result'))) start++
    mergeByteStores(node, start, get.reads)
  }
  return node
}
