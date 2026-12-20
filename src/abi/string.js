/**
 * src/abi/string — string carriers.
 *
 * Carriers are named exports. stringOps selects from the binding's carrier
 * hint; ctx.abi.string holds the fixed SSO default.
 *
 * Carriers:
 *   - `sso`         default. NaN-boxed STRING pointer (PTR.STRING=4) with
 *                   Small-String-Optimization for ≤6 ASCII chars packed inline
 *                   in the aux+offset fields.
 *   - `jsstring`    externref boundary parameters with proven length/charCodeAt
 *                   uses, through `wasm:js-string` imports.
 *
 * No `name`/`type` discriminant field — carriers are referenced by object
 * identity from the default-bundle in `src/abi/index.js`.
 *
 * @module src/abi/string
 */

// ─────────────────────────────────────────────────────────────────────────
// Op contract (shared by every carrier)
//
//     ops.<op>(...slotCarriers, ctx) → wasm IR
//
//   - Every string-valued argument is a **slot-carrier IR**: IR whose runtime
//     WASM value matches `slotTypes[0]`. Under `sso` that's `f64` (the NaN-
//     boxed pointer); under `jsstring` that's `externref`. The caller is
//     responsible for producing slot-carrier IR — typically
//     `asF64(emit(strNode))` today; once non-f64 string slots ship, call
//     sites switch to a carrier-driven `coerceSlot` helper.
//   - The op is self-contained: it inlines whatever WASM
//     reinterprets/wraps it needs to reach its stdlib helper signature.
//     `sso` emits `['i64.reinterpret_f64', sF64]` inline rather than
//     importing `asI64` from `src/ir.js` — this module is loaded transitively
//     from `src/ctx.js`, so importing back into `src/ir.js` would read
//     `LAYOUT.NAN_PREFIX_BITS` before `src/ctx.js`'s `LAYOUT` const is bound.
//   - `ctx` is the ambient compilation context, passed last. Each op
//     registers its stdlib dependency via `ctx.core.includes.add(name)`.
//
// Layout the `sso` ops are calibrated against (defined in `src/ctx.js`):
//   - LAYOUT.NAN_PREFIX_BITS, LAYOUT.TAG_SHIFT, LAYOUT.AUX_SHIFT,
//     LAYOUT.OFFSET_MASK, LAYOUT.SSO_BIT
//   - PTR.STRING = 4
// ─────────────────────────────────────────────────────────────────────────

// ── sso ───────────────────────────────────────────────────────────────────

// Local inline coercer — IR-only, no src/* import (cycle safety). Caller is
// expected to pass IR whose WASM-level value is already f64 (e.g. via
// `asF64(emit(strNode))`); this wraps the unbox to i64 the stdlib helpers
// take. Kept as a one-liner so each op reads as a single `call`.
const ssoI64 = (sF64) => ['i64.reinterpret_f64', sF64]
/** Whether the code `n` runs a call. */
const calls = (n) => Array.isArray(n) && (typeof n[0] === 'string' && (n[0].startsWith('call') || n[0].startsWith('return_call')) || n.some(calls))

import { isReassigned, isLeaf, walkAst } from '../ast.js'
import { LAYOUT, oobNanIR, ssoBitI64Hex } from '../../layout.js'
import { declareLocal, freshEmitId } from '../compile/active-function.js'

/** Pre-shifted SSO discriminator — layout.js is cycle-free; the thunk exists for
 *  load-order laziness ONLY. Deliberately NOT memoized: a module-level memo of a
 *  runtime-BUILT string dangles across the self-compile kernel's `_clear()` arena
 *  rewind (warm compile #2 interpolated the stale pointer's garbage bytes into
 *  `(i64.const …)` → watr "Bad int") — the same dangling-cache class as DOLLAR
 *  (see scripts/self.js setupSelf). Recomputing is a few ops at
 *  emit time; correctness over a micro-memo. */
const ssoBitI64 = () => ssoBitI64Hex()

/** Cycle-safe local alias of the EmitFrame authority (does not import ir.js). */
const freshId = (ctx) => freshEmitId(ctx)

/** Allocate a fresh i64 local in the current function. Replicated here (not
 *  imported from `src/ir.js`) to keep this module loadable during ctx.js
 *  bootstrap — see header note about the cycle. */
const allocLocalI64 = (ctx, tag) => {
  let name
  do { name = `_${tag}${freshId(ctx)}` } while (ctx.func.locals.has(name))
  return declareLocal(ctx, name, 'i64')
}
const allocLocalI32 = (ctx, tag) => {
  let name
  do { name = `_${tag}${freshId(ctx)}` } while (ctx.func.locals.has(name))
  ctx.func.locals.set(name, 'i32')
  return name
}


// Heap views keep their unit length in aux; owned strings keep it at offset-4.
const heapLength = (ptr, off) => ['if', ['result', 'i32'],
  ['i64.ne', ['i64.and', ptr, ['i64.const', `0x${(BigInt(LAYOUT.SLICE_BIT) << 32n).toString(16)}`]], ['i64.const', 0]],
  ['then', ['i32.and', ['i32.wrap_i64', ['i64.shr_u', ptr, ['i64.const', 32]]], ['i32.const', LAYOUT.SLICE_LEN_MASK]]],
  ['else', ['if', ['result', 'i32'], ['i32.lt_u', off, ['i32.const', 4]],
    ['then', ['i32.const', 0]], ['else', ['i32.load', ['i32.sub', off, ['i32.const', 4]]]]]]]

/** Per-use cheap form of `charCodeAt` against a pre-decomposed param receiver
 *  (shape 1): a bounds check plus a 2-arm SSO/heap unit select reading the four
 *  i32 decode locals in `dec`. The index is referenced three times, so a
 *  side-effecting `iI32` is spilled to a scratch local first — leaves are safe
 *  to duplicate. `oobNan` picks the OOB contract / result type exactly as in
 *  the generic path. */
function emitDecompCharRead(dec, iI32, ctx, oobNan, inBounds = false) {
  const rt = oobNan ? 'f64' : 'i32'
  let idx = iI32, spill = null
  if (!isLeaf(iI32)) { spill = allocLocalI32(ctx, 'ci'); idx = ['local.get', `$${spill}`] }
  const ssoByteExpr = ['i32.wrap_i64', ['i64.and',
    ['i64.shr_u', ['local.get', `$${dec.ptr64}`], ['i64.mul', ['i64.extend_i32_u', idx], ['i64.const', 7]]],
    ['i64.const', '0x7f']]]
  const heapByteExpr = ['i32.load16_u', ['i32.add', ['local.get', `$${dec.loadbase}`], ['i32.shl', idx, ['i32.const', 1]]]]
  // Both arms are trap-free: the prologue routes an SSO receiver's speculative
  // heap load to memory[0 + 2*idx], and an in-bounds SSO idx is at most 6. Speed
  // tier in a compact graph uses a select that unswitchStringRepLoop can fold
  // out of the loop. Other tiers/large graphs keep the predictable branch —
  // evaluating both arms without the unswitch regresses the self-compile parser.
  const canUnswitch = ctx.transform.optimize?.unswitchStringRepLoop === true && ctx.funcs.list.length <= 64
  const ccByte = canUnswitch
    ? ['select', ssoByteExpr, heapByteExpr, ['local.get', `$${dec.sso}`]]
    : ['if', ['result', 'i32'], ['local.get', `$${dec.sso}`], ['then', ssoByteExpr], ['else', heapByteExpr]]
  // `inBounds`: the index is proven in [0, len) by an enclosing canonical scan
  // (analyze.js inBoundsCharCodeAt / splitCharScanLoops' in-bounds main loop), so
  // the OOB arm is dead — drop the per-char `i >= len` compare. This is what turns
  // a split char-scan loop into a bare load (the `if(sso)` arm is loop-invariant and
  // V8-folds), matching AS/native on tokenizer-shape scans. Otherwise keep the guard.
  if (!inBounds) dec.bounded = true   // (the prologue loads the length only for a read that tests it)
  const use = inBounds
    ? (oobNan ? ['f64.convert_i32_u', ccByte] : ccByte)
    : ['if', ['result', rt],
        ['i32.ge_u', idx, ['local.get', `$${dec.len}`]],
        ['then', oobNan ? oobNanIR() : ['i32.const', 0]],
        ['else', oobNan ? ['f64.convert_i32_u', ccByte] : ccByte]]
  return spill
    ? ['block', ['result', rt], ['local.set', `$${spill}`, iI32], use]
    : use
}

/** A string local's decoding goes where the local is declared (compile/emit/dispatch.js emitDecl):
 *  the places a frame's declarations left are filled once its body is emitted, a named function's
 *  (compile/emit-func.js) and a closure's (compile/closure-emit.js) alike. A frame that left places
 *  and filled none read its string as one of no length. */
export function fillStringDecls(ctx) {
  if (ctx.func.charDecomp) for (const dec of ctx.func.charDecomp.values()) if (dec.local)
    for (const place of ctx.func.stringDecls.get(dec.param)) { place[0] = 'block'; place.push(...emitCharDecompPrologue(dec)) }
}

/** Emit the function-entry decomposition prologue for the param-fast-path
 *  shape of `charCodeAt`. Decodes the f64 NaN-box once per call into three i32
 *  scratch locals (`base`, `len`, `sso`) recorded in `dec`. Per-iter
 *  `charCodeAt` then collapses to a length compare + 2-arm select; the load
 *  from `(base + 2*i)` stays memory-safe when SSO because the inner select
 *  reroutes the address to 0 (always-valid memory[0]).
 *
 *  Returns an array of IR statements suitable for splicing between the boxed-
 *  param inits and the user body in `emitFunc`. The off<4 guard preserves the
 *  pre-decomp semantics: any pointer with offset bits below 4 (null/undefined
 *  reaching here via type error) gets `len=0` so every bounds check trips and
 *  every `charCodeAt` returns 0 — same shape as the legacy `__char_at`. */
export function emitCharDecompPrologue(dec) {
  // Receiver expression: a param's local slot (shape-1 classic) or a stable
  // module global (dec.recvGlobal — the parser-state shape: `cur.charCodeAt(idx)`
  // against a global assigned only outside the scanning function). Built fresh
  // (IR nodes must not be structurally shared; also the self-compile kernel
  // compiles this file — stick to constructs jz itself supports).
  const ptr = ['i64.reinterpret_f64', dec.recvGlobal ? ['global.get', dec.recvGlobal] : ['local.get', `$${dec.param}`]]
  const ssoTest = ['i64.ne',
    ['i64.and', ptr, ['i64.const', ssoBitI64()]],
    ['i64.const', 0]]
  const offMask = `0x${LAYOUT.OFFSET_MASK.toString(16).toUpperCase()}`
  const off = ['i32.wrap_i64', ['i64.and', ptr, ['i64.const', offMask]]]
  // SSO length lives at payload bits 42-44 (7-bit-codec layout; see module/string.js).
  const ssoLen = ['i32.wrap_i64', ['i64.and', ['i64.shr_u', ptr, ['i64.const', 42]], ['i64.const', 7]]]
  // Heap length is `i32.load(off - 4)`; guard against off<4 (corrupt/non-string
  // payload) so the load doesn't trap on a wrapped-negative address.
  // (a body whose every read is proven in bounds tests no length: none is loaded)
  const lenSet = len => dec.bounded ? [['local.set', `$${dec.len}`, len]] : []
  return [
    ['if',
      ssoTest,
      ['then',
        ['local.set', `$${dec.sso}`, ['i32.const', 1]],
        ['local.set', `$${dec.base}`, off],
        ['local.set', `$${dec.ptr64}`, ptr],   // full payload: SSO chars are 7-bit, span into aux
        ...lenSet(ssoLen),
        // SSO: route every per-iter load to address 0 (always valid, byte
        // discarded by the outer select).
        ['local.set', `$${dec.loadbase}`, ['i32.const', 0]]],
      ['else',
        ['local.set', `$${dec.sso}`, ['i32.const', 0]],
        ['local.set', `$${dec.base}`, off],
        ...lenSet(heapLength(ptr, off)),
        // Heap: per-iter loads use the real string-data base.
        ['local.set', `$${dec.loadbase}`, off]]],
  ]
}

// True iff every call expression in `body` is a `.charCodeAt` member call and
// no suspension point (yield/await) or `new` appears — the stability proof for
// shape-1b global decomposition: nothing that runs during this function can
// reassign a module global. Escaped arrows are safe to ignore beyond their
// visible call nodes: they only run when called, and every call here is
// charCodeAt (single-threaded).
export function bodyOnlyCharCodeAtCalls(body) {
  if (!Array.isArray(body)) return true
  const op = body[0]
  if (op === 'yield' || op === 'await' || op === 'new') return false
  if (op === '()' || op === '?.()') {
    const callee = body[1]
    if (!(Array.isArray(callee) && (callee[0] === '.' || callee[0] === '?.') && callee[2] === 'charCodeAt')) return false
  }
  for (let i = 1; i < body.length; i++) if (!bodyOnlyCharCodeAtCalls(body[i])) return false
  return true
}

/** The decode locals of a string held in a name whose value never changes: a non-boxed
 *  parameter's, read at the function's entry, or those of a local declared a string and
 *  never written again, read where it is declared (compile/emit/dispatch.js emitDecl
 *  leaves the place, `stringDecls`: a string a guard or a kind test proved, a line of a
 *  list, a call's result). Null for any other receiver: a boxed parameter is read
 *  through its cell, and `s = s + 'X'` would leave the locals behind the string. The
 *  slot is an f64 (a parameter narrowed to an integer has none to reinterpret). */
function decomposed(sF64, ctx) {
  if (!Array.isArray(sF64) || sF64[0] !== 'local.get') return null
  const raw = typeof sF64[1] === 'string' ? sF64[1] : ''
  const name = raw.startsWith('$') ? raw.slice(1) : raw
  const param = ctx.func.current?.params?.find(p => p.name === name)
  const local = !param && ctx.func.stringDecls?.has(name) === true
  if (!(local || (param && param.type === 'f64' && param.ptrKind == null))
      || ctx.func.boxed?.has(name) || !ctx.func.body || isReassigned(ctx.func.body, name)) return null
  if (!ctx.func.charDecomp) ctx.func.charDecomp = new Map()
  let dec = ctx.func.charDecomp.get(name)
  if (!dec) {
    const base = `${name}$ccbase`
    const len = `${name}$cclen`
    const sso = `${name}$ccsso`
    // `loadbase` is the address used for the per-iter `load16_u`: equal
    // to `base` when heap (real string data) and 0 when SSO (memory[0]
    // is always valid; the loaded unit is ignored but the outer select
    // discards it). Pre-computing it in the prologue removes a
    // per-iter `select` and lets V8 fold the add into the load.
    const loadbase = `${name}$ccldb`
    const ptr64 = `${name}$ccp64`
    ctx.func.locals.set(base, 'i32')
    ctx.func.locals.set(len, 'i32')
    ctx.func.locals.set(sso, 'i32')
    ctx.func.locals.set(loadbase, 'i32')
    ctx.func.locals.set(ptr64, 'i64')   // full SSO payload for 7-bit char extraction
    dec = { base, len, sso, loadbase, ptr64, param: name, local }
    ctx.func.charDecomp.set(name, dec)
  }
  return dec
}

/** Whether the active function reads a unit of the string in `name` (`name.charCodeAt(i)`):
 *  its decode locals are then made, and its length is one of them. */
function readsUnits(ctx, name) {
  const f = ctx.func
  if (f.unitNames == null) {
    const names = f.unitNames = new Set()
    walkAst(f.body, { enter: (n) => {
      if (n[0] === '()' && Array.isArray(n[1]) && n[1][0] === '.' && n[1][2] === 'charCodeAt' && typeof n[1][1] === 'string') names.add(n[1][1])
    } })
  }
  return f.unitNames.has(name)
}

export const sso = {
  // Wasm slot type a string value occupies under this carrier: the f64
  // NaN-boxed slot (PTR.STRING tag in the high bits, SSO inline data or
  // 32-bit heap offset in the low). Read by `src/compile.js` signature
  // synthesis to type string params/returns at the JS↔wasm boundary.
  slotTypes: ['f64'],

  ops: {
    /** Code-unit length. Receiver: f64 slot carrier. Returns i32 — caller widens
     *  to f64 if it needs JS-spec `.length` semantics. */
    length: (sF64, ctx) => {
      // The length of a string local the function decodes for its unit reads is the local the decoding
      // fills (`while (i < s.length && …)` asks it each round). A parameter's stays the call: its scans
      // ask it once, ahead of the loop.
      const name = Array.isArray(sF64) && sF64[0] === 'local.get' && typeof sF64[1] === 'string' ? (sF64[1].startsWith('$') ? sF64[1].slice(1) : sF64[1]) : null
      const dec = name != null && Array.isArray(ctx.func.body) && ctx.func.stringDecls?.has(name) && readsUnits(ctx, name) ? decomposed(sF64, ctx) : null
      if (dec) { dec.bounded = true; return ['local.get', `$${dec.len}`] }
      ctx.core.includes.add('__str_length')
      return ['call', '$__str_length', ssoI64(sF64)]
    },

    /** Char code at index i. Receiver: f64 slot carrier; index: i32. The
     *  `oobNan` flag picks the out-of-bounds contract (see the param comment
     *  below): `false` ⇒ i32 result, `0` for OOB (raw-byte primitive);
     *  `true` ⇒ f64 result, NaN for OOB (JS-spec `String.prototype.charCodeAt`).
     *
     *  Two emission shapes, picked at the call site:
     *
     *  1. **Param-decomposition fast path** — when the receiver is a `local.get`
     *     of a function parameter that isn't boxed (no closure mutation) and
     *     isn't a generator/async frame slot, we hoist the SSO-bit test, offset
     *     extraction, and heap-length load to a function-entry prologue. The
     *     prologue writes three i32 locals — `$<p>$ccbase`, `$<p>$cclen`,
     *     `$<p>$ccsso` — once per call. Every `charCodeAt` in the body collapses
     *     to a length compare + a 2-arm select between the two unit
     *     formulations: `(payload >> (i*7)) & 0x7F` for the SSO packed form
     *     and `i32.load16_u (base + 2*i)` for the heap form. Memory safety of the
     *     load when the string is actually SSO is preserved by feeding the load
     *     address through `select(0, base+2*i, sso)` — for SSO strings the load
     *     reads unit 0 of linear memory (always valid in wasm), and the outer
     *     select discards the garbage. Tokenizer-shape loops go from ~13
     *     instructions per char (5 of them loop-invariant but un-LICM'd by V8
     *     because of the surrounding `if/else`) to 4: `local.get`, `i32.ge_u`,
     *     `i32.add`, `i32.load16_u`. Closes the AS gap on the tokenizer pin.
     *
     *  2. **Generic inline fallback** — when the receiver is some other
     *     expression (member access, call result, ternary on f64 strings, etc.)
     *     we emit the SSO-vs-heap dispatch in line. Watr's L2 default keeps the
     *     WAT-level inliner off (regex-split miscompile, watr 4.6.4), so we
     *     can't rely on watr to inline `__char_at` for us. Side-effect-free
     *     leaves (`local.get` of non-param locals, `*.const`, `global.get`)
     *     duplicate the f64→i64 reinterpret at every use and trust V8 CSE;
     *     anything heavier spills once to an i64 temp so each branch reuses the
     *     same value.
     *
     *  Function-entry prologue emission for shape 1 happens in
     *  `src/compile.js#emitFunc` — it drains `ctx.func.charDecomp` after the
     *  body emit completes and splices an init block between the boxed-param
     *  inits and the user statements. */
    charCodeAt: (sF64, iI32, ctx, oobNan = false, inBounds = false) => {
      // `oobNan` selects the out-of-bounds semantics and result type:
      //   - false (default): OOB → `i32.const 0`, result i32 — the raw-byte
      //     primitive used by the `buf += s[i]` append-byte fast path.
      //   - true: OOB → numeric NaN, result f64 — the JS-spec `charCodeAt`
      //     contract (`pos < 0 || pos >= length` ⇒ NaN). The parser hot loop
      //     `while ((cc = s.charCodeAt(i++)) <= 32)` relies on `NaN <= 32`
      //     being false to terminate; an i32 `0` would loop forever.
      // A fresh OOB node per use — IR nodes must not be structurally shared
      // (later passes mutate in place).
      const mkOob = () => oobNan ? oobNanIR() : ['i32.const', 0]
      const rt = oobNan ? 'f64' : 'i32'
      const widen = b => oobNan ? ['f64.convert_i32_u', b] : b
      // Shape 1: receiver is a name whose string never changes (`decomposed`).
      const dec = decomposed(sF64, ctx)
      if (dec) return emitDecompCharRead(dec, iI32, ctx, oobNan, inBounds)

      // Shape 1b: receiver is a `global.get` of a module global that is STABLE
      // within this function — the layered-parser hot shape (`cur.charCodeAt(idx)`
      // in subscript's space/peek/next loops, where `cur` is module state written
      // only by parse() entry, never by the scanning function). Same entry
      // decomposition as the param path. Soundness gates:
      //   - the global is never assigned in this function's body, AND
      //   - the body's only call expressions are `.charCodeAt` member calls (so
      //     no user call can transitively reassign the global mid-function), AND
      //   - no yield/await (a suspension point lets foreign code write it).
      // Gated on charDecompGlobals — only emitFunc's named-function path drains
      // the prologue (closure bodies have no collectParamInits; an undrained
      // decomposition would read len=0 and misreport every char as OOB).
      if (Array.isArray(sF64) && sF64[0] === 'global.get' && ctx.func.charDecompGlobals) {
        const raw = typeof sF64[1] === 'string' ? sF64[1] : ''
        const name = raw.startsWith('$') ? raw.slice(1) : raw
        if (name && ctx.func.body
            && !isReassigned(ctx.func.body, name)
            && bodyOnlyCharCodeAtCalls(ctx.func.body)) {
          if (!ctx.func.charDecomp) ctx.func.charDecomp = new Map()
          const key = `#g:${name}`
          let dec = ctx.func.charDecomp.get(key)
          if (!dec) {
            const base = `${name}$ccbase`
            const len = `${name}$cclen`
            const sso = `${name}$ccsso`
            const loadbase = `${name}$ccldb`
            const ptr64 = `${name}$ccp64`
            ctx.func.locals.set(base, 'i32')
            ctx.func.locals.set(len, 'i32')
            ctx.func.locals.set(sso, 'i32')
            ctx.func.locals.set(loadbase, 'i32')
            ctx.func.locals.set(ptr64, 'i64')
            dec = { base, len, sso, loadbase, ptr64, param: name, recvGlobal: `$${name}`, global: true }
            ctx.func.charDecomp.set(key, dec)
          }
          return emitDecompCharRead(dec, iI32, ctx, oobNan, inBounds)
        }
      }

      // Shape 2: generic inline form for non-param receivers.
      //
      // Both the receiver `sF64` and the index `iI32` are duplicated across the
      // SSO/heap branches (and within each branch for bounds + load). Either
      // side may be a side-effecting expression — e.g. parse.js's `str[i++]`
      // lowers to a charCodeAt whose index is a `(block (local.set $tmp
      // (f64.add (f64.load $i) 1)) (f64.store $i $tmp) (local.get $tmp))` —
      // so we MUST spill anything that isn't side-effect-free to a local
      // before referencing it more than once. Leaves (`local.get`, `*.const`,
      // `global.get`) are safe to duplicate; everything else is spilled.
      const sLeaf = isLeaf(sF64)
      const iLeaf = isLeaf(iI32)
      const ptrI64Expr = ssoI64(sF64)
      let ptrName = null
      let getPtr
      if (sLeaf) {
        getPtr = () => ssoI64(sF64)
      } else {
        ptrName = allocLocalI64(ctx, 'cc')
        getPtr = () => ['local.get', `$${ptrName}`]
      }
      let idxName = null
      let getIdx
      if (iLeaf) {
        getIdx = () => iI32
      } else {
        idxName = allocLocalI32(ctx, 'ci')
        getIdx = () => ['local.get', `$${idxName}`]
      }
      const offMask = `0x${LAYOUT.OFFSET_MASK.toString(16).toUpperCase()}`
      const offExpr = () => ['i32.wrap_i64', ['i64.and', getPtr(), ['i64.const', offMask]]]
      const ssoLen = ['i32.wrap_i64', ['i64.and', ['i64.shr_u', getPtr(), ['i64.const', 42]], ['i64.const', 7]]]
      const ssoByte = ['i32.wrap_i64', ['i64.and',
        ['i64.shr_u', getPtr(), ['i64.mul', ['i64.extend_i32_u', getIdx()], ['i64.const', 7]]],
        ['i64.const', '0x7f']]]
      const ssoBranch = ['if', ['result', rt],
        ['i32.ge_u', getIdx(), ssoLen],
        ['then', mkOob()],
        ['else', widen(ssoByte)]]
      const heapLen = heapLength(getPtr(), offExpr())
      const heapByte = ['i32.load16_u', ['i32.add', offExpr(), ['i32.shl', getIdx(), ['i32.const', 1]]]]
      const heapBranch = ['if', ['result', rt],
        ['i32.lt_u', offExpr(), ['i32.const', 4]],
        ['then', mkOob()],
        ['else', ['if', ['result', rt],
          ['i32.ge_u', getIdx(), heapLen],
          ['then', mkOob()],
          ['else', widen(heapByte)]]]]
      const dispatch = ['if', ['result', rt],
        ['i64.ne', ['i64.and', getPtr(), ['i64.const', ssoBitI64()]], ['i64.const', 0]],
        ['then', ssoBranch],
        ['else', heapBranch]]
      if (sLeaf && iLeaf) return dispatch
      const preface = ['block', ['result', rt]]
      if (!sLeaf) preface.push(['local.set', `$${ptrName}`, ptrI64Expr])
      if (!iLeaf) preface.push(['local.set', `$${idxName}`, iI32])
      preface.push(dispatch)
      return preface
    },

    /** Content equality. Both args: f64 slot carriers. Returns i32 boolean.
     *  The bit-eq fast path is inlined at the site: static-literal dedup, SSO
     *  packing and slice interning make identical bits the DOMINANT equal case
     *  (a compiler comparing tree tags against literals hits it ~always), so
     *  most comparisons skip the __str_eq call entirely. Content compare only
     *  on bit-mismatch. */
    eq: (aF64, bF64, ctx) => {
      ctx.core.includes.add('__str_eq')
      // i64 temps allocated through the passed ctx — importing ir.js's tempI64
      // here would close the abi→ir→ctx→abi module cycle the kernel bundler
      // rejects (mirrors freshLocal's registration).
      const fresh = () => {
        let n
        do { n = `seq${freshId(ctx)}` } while (ctx.func.locals.has(n))
        ctx.func.locals.set(n, 'i64')
        return n
      }
      const ta = fresh(), tb = fresh()
      return ['block', ['result', 'i32'],
        ['local.set', `$${ta}`, ssoI64(aF64)],
        ['local.set', `$${tb}`, ssoI64(bF64)],
        ['if', ['result', 'i32'],
          ['i64.eq', ['local.get', `$${ta}`], ['local.get', `$${tb}`]],
          ['then', ['i32.const', 1]],
          ['else', ['call', '$__str_eq', ['local.get', `$${ta}`], ['local.get', `$${tb}`]]]]]
    },

    /** Three-way code-unit compare. Both args: f64 slot carriers. Returns i32 ∈ {-1, 0, 1}. */
    cmp: (aF64, bF64, ctx) => {
      ctx.core.includes.add('__str_cmp')
      return ['call', '$__str_cmp', ssoI64(aF64), ssoI64(bF64)]
    },

    /** Concat with ToString coercion on both sides. Both args: f64 slot
     *  carriers. Returns f64 (the new STRING ptr's slot carrier).
     *  Named `cat`, not `concat`: under self-compile this op is invoked as a
     *  method on the statically-untyped `ctx.abi.string.ops` receiver, and the
     *  name `concat` collides with `Array.prototype.concat` — the method-call
     *  dispatcher's string/array runtime guess (emit.js) would hijack it into a
     *  bogus array concat. A non-builtin name routes through dynamic property
     *  dispatch (load the closure slot, call it) correctly. */
    cat: (aF64, bF64, ctx) => {
      ctx.core.includes.add('__str_concat_fresh')
      return ['call', '$__str_concat_fresh', ssoI64(aF64), ssoI64(bF64)]
    },

    /** Concat assuming both sides are already strings (skip ToString).
     *  `long`: a side is statically longer than the SSO capacity, so the
     *  result is heap-only and the twin without SSO arms serves. */
    concatRaw: (aF64, bF64, ctx, long = false) => {
      const fn = '__str_concat_raw_fresh' + (long ? '_long' : '')
      ctx.core.includes.add(fn)
      return ['call', '$' + fn, ssoI64(aF64), ssoI64(bF64)]
    },

    /** `a + b` into the binding `a` was read from, both strings: the append of a
     *  build (module/string.js `__sb_append`). Its result goes to that binding and
     *  nowhere else, which compile/string-builder.js holds the emitted module to.
     *  A module's binding with a call among the operands is read again after them:
     *  what the call ran may have reached it. `long`: as `concatRaw`'s, of `b`. */
    append: (aF64, bF64, ctx, long = false) => {
      const at = aF64[0] === 'global.get' && calls(bF64), fn = '__sb_append' + (at ? '_at' : '') + (long ? '_long' : '')
      ctx.core.includes.add(fn)
      if (!at) return ['call', '$' + fn, ssoI64(aF64), ssoI64(bF64)]
      const again = () => ssoI64(['global.get', aF64[1]])
      ctx.core.includes.add('__str_length')
      return ['call', '$' + fn, ssoI64(aF64), ['call', '$__str_length', again()], ssoI64(bF64), again()]
    },

    /** The same of one code unit (an i32). */
    appendUnit: (aF64, unit, ctx) => {
      ctx.core.includes.add('__sb_append_unit')
      return ['call', '$__sb_append_unit', ssoI64(aF64), unit]
    },
  },
}

// ── jsstring ──────────────────────────────────────────────────────────────
//
// Native JS string parameters via JS String Builtins.
// Under this carrier, string values flow across the wasm boundary as
// `externref` instead of nanbox-tagged heap offsets. String operations
// (`length` and proven in-bounds `charCodeAt`) are emitted as
// calls to imports from the `wasm:js-string` namespace — engine-provided
// builtins that read the engine's native String representation.
//
//   Spec: https://webassembly.github.io/js-string-builtins/js-api/
//
// The JS host enables this carrier for exported string parameters whose uses
// narrow/jsstring-carrier.js proves safe. WASI and jsstring:false retain SSO.
// Only length and in-bounds charCodeAt are implemented; other uses keep the
// ordinary carrier. compile/index.js emits imports recorded in ctx.core.jsstring,
// and interop.js supplies the fallback implementations.

export const jsstring = {
  // Wasm slot type for parameters selected by the boundary narrowing pass.
  slotTypes: ['externref'],

  // Reserved builtin inventory; active imports are recorded by the ops below.
  imports: ['length', 'charCodeAt', 'concat', 'fromCharCode', 'substring',
            'codePointAt', 'compare', 'test', 'intoCharCodeArray', 'fromCharCodeArray'],

  // Op hooks — string operations routed through this carrier. Inputs are
  // already externref-typed (the param/local that carries the value); outputs
  // are i32 (`length`, `charCodeAt`) or (for future ops) externref again.
  // Each op registers its builtin import via `ctx.core.jsstring.add(name)`;
  // `compile.js` drains the set into `(import "wasm:js-string" …)` nodes.
  ops: {
    /** Code-unit length. Receiver: externref. Returns i32 — caller widens to f64
     *  if it needs JS-spec `.length` (a number for the JS-visible export). */
    length: (sExt, ctx) => {
      ctx.core.jsstring.add('length')
      return ['call', '$__jss_length', sExt]
    },

    /** Char code at index i. Receiver: externref; index: i32. Returns i32.
     *  `wasm:js-string.charCodeAt` traps on OOB — callers must only use this
     *  shape under an in-bounds proof (analyze.js `inBoundsCharCodeAt`). The
     *  generic OOB-NaN contract is still handled via the SSO fallback (which
     *  doesn't apply when the receiver is externref — see core.js dispatch). */
    charCodeAt: (sExt, iI32, ctx) => {
      ctx.core.jsstring.add('charCodeAt')
      return ['call', '$__jss_charCodeAt', sExt, iI32]
    },
  },
}

// Signatures for the `wasm:js-string` imports this carrier emits. Indexed by
// builtin name (the bare key drained from `ctx.core.jsstring`); `compile.js`
// builds the `(import …)` node from this table.
export const JSS_IMPORT_SIGS = {
  length:       { params: ['externref'],            result: 'i32' },
  charCodeAt:   { params: ['externref', 'i32'],     result: 'i32' },
}
