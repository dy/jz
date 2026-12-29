/**
 * Closure funcs section — body dedup, then table finalize + ABI shrink.
 *
 * Split out of assemble.js (pipeline-minimality slice) — pure move, no
 * behavior change. See ../assemble.js for the stage contract and
 * `.work/archive/assemble-outliers.md` §4 for why these two phases share a file
 * (adjacent in call order: dedup runs immediately before finalize,
 * compile/index.js:2894-2896).
 */

import { ctx, resolveIncludes } from '../../ctx.js'
import { walkAst, some, cloneNode } from '../../ast.js'
import { MAX_CLOSURE_ARITY } from '../../ir.js'

/**
 * Phase: closure-body dedup.
 *
 * Two closures with structurally-equal bodies (same shape after alpha-renaming
 * locals/params) are emitted as a single function — duplicates redirect through
 * the elem table to the canonical name. Closure bodies often share shape because
 * the same inner arrow can be instantiated in many places (e.g. parser combinators).
 */
// Module-scope helpers for dedupClosureBodies below — deliberately NOT
// function-scoped consts captured by the nested walk closures: a function-
// scoped binding captured 2-3 arrow levels deep tripped a latent self-compile
// closure-capture defect (reference emitted without declaration,
// 'SENTINELf..._N is not in scope'; banked in .work/archive/todo.md 2026-08-19).
// Module-scope bindings never enter the capture machinery.
const mix = (h, x) => Math.imul(h ^ x, 0x01000193) | 0
const mixStr = (h, str) => {
  for (let i = 0; i < str.length; i++) h = mix(h, str.charCodeAt(i))
  return h
}
const numberBits = new DataView(new ArrayBuffer(8))
// (a number by its bits, -0 apart from 0; every NaN is one value)
const mixNumber = (h, n) => {
  numberBits.setFloat64(0, n === n ? n : NaN, true)
  return mix(mix(mix(h, 11), numberBits.getUint32(0, true)), numberBits.getUint32(4, true))
}

/**
 * Phase: calls of known closure bodies.
 *
 * A call the emitter tagged with the summary closure ids its callee can be
 * (`closureIds`, module/function.js ctx.closure.call: a record's field or a
 * binding the summary types as closures, `br.read(k)` on a reader a factory
 * returned) calls the bodies emitted for them: every value of the callee
 * carries one of those bodies' table indices. One body is a direct call, the
 * call the table makes. Several, where `families` (the pass
 * `callClosureFamilies`), are tests of the callee's index that halve the bodies
 * left, down to a direct call of each (`familyCall`). Left indirect where an
 * id names several bodies (its literal emitted in two copies of its
 * function), and everywhere when a closure the summary never saw was emitted
 * (a body cloned after it ran, which such a field may hold). Runs before the
 * dedup, which renames these calls with the rest.
 */
export function devirtClosureCalls(sec, families = false) {
  const ids = ctx.closure.summaryId
  if (!ids?.size) return
  const bodyOf = new Map()
  for (const [name, id] of ids) {
    if (id === undefined) return
    bodyOf.set(id, bodyOf.has(id) ? null : name)
  }
  for (const fn of [...sec.funcs, ...sec.start]) walkAst(fn, { exit: (n, parent, i) => {
    if (n[0] !== 'call_indirect' || !n.closureIds || !parent) return
    const names = []
    for (const id of n.closureIds) { const name = bodyOf.get(id); if (!name) return; names.push(name) }
    if (names.length === 1) parent[i] = ['call', `$${names[0]}`, ...n.slice(2, -1)]
    // (a call of a constant table's element is the table dispatch's, tagged at its emit
    // (emit/call.js tagFnArrayDispatch): that pass switches on the element's index and
    // types each arm's arguments, where these arms call through the closure's own form)
    else if (families && n.dvArr == null && names.length <= FAMILY_MAX) parent[i] = familyCall(fn, n, names) ?? n
  } })
}

/**
 * A call of one of at most this many known bodies is tests and direct calls.
 * An engine takes a call of up to four targets apart by its own feedback and
 * calls past that through the table: a field holding one of five closures,
 * each a line, took 12.6 ns a call on an Apple M4 and takes 2.8, and one of
 * sixteen 10.9 and 3.1 (bench/_loops/family.mjs, at 'speed'). A call site
 * holds a call a body, so the bound is one of bytes: a family past it stays
 * one indirect call.
 */
const FAMILY_MAX = 32
const isPlain = (a) => a[0] === 'local.get' || a[0] === 'f64.const' || a[0] === 'i32.const' || a[0] === 'i64.const'
/** Where a function's own statements begin: past its name and its declarations. */
const headEnd = (fn) => {
  let i = 1
  while (i < fn.length && (typeof fn[i] === 'string' || ['export', 'type', 'param', 'result', 'local'].includes(fn[i][0]))) i++
  return i
}
/** A local of `type` declared in `fn`, named by its place among the declarations. */
const declare = (fn, type) => {
  const at = headEnd(fn), name = `$__fam${at}`
  fn.splice(at, 0, ['local', name, type])
  return name
}
/** The bodies `order[lo..hi)` under tests of the index in `ix`: one is a call, more are halved by the middle slot. */
const halve = (names, slots, order, args, ix, lo, hi) => {
  if (hi - lo === 1) return ['call', `$${names[order[lo]]}`, ...args.map(cloneNode)]
  const mid = (lo + hi) >> 1
  return ['if', ['result', 'f64'], ['i32.lt_u', ['local.get', ix], ['i32.const', slots[order[mid]]]],
    ['then', halve(names, slots, order, args, ix, lo, mid)], ['else', halve(names, slots, order, args, ix, mid, hi)]]
}
/**
 * The indirect call `n` of `fn` as a choice among the bodies `names`, or null
 * where one has no slot. The operands run once, in their order, into locals,
 * then the index: the callee's index is one of the bodies' slots, so tests of
 * it against the middle slot of those left reach each body's direct call in
 * as many steps as halve the family.
 */
const familyCall = (fn, n, names) => {
  const slots = names.map(name => ctx.closure.table.indexOf(name))
  if (slots.includes(-1)) return null
  const head = [], args = n.slice(2, -1)
  for (let k = 0; k < args.length; k++) if (!isPlain(args[k])) {
    const l = declare(fn, args[k].type ?? 'f64')
    head.push(['local.set', l, args[k]])
    args[k] = ['local.get', l]
  }
  const ix = declare(fn, 'i32')
  head.push(['local.set', ix, n[n.length - 1]])
  const order = names.map((_, k) => k).sort((x, y) => slots[x] - slots[y])
  return ['block', ['result', 'f64'], ...head, halve(names, slots, order, args, ix, 0, names.length)]
}

/**
 * Phase: the table slots an indirect call of known closures lands on.
 *
 * A call the emitter tagged with its callee's summary closure ids is given
 * the slots of every body emitted for them (`slots`): the fixed-memory proof
 * follows the call to those bodies alone (compile/fixed-memory.js). An id
 * no body was emitted for names a closure no value can hold. Untagged
 * everywhere when a closure the summary never saw was emitted, as
 * devirtClosureCalls leaves every call; an untagged call may land on any
 * entry of the table. Runs before the dedup, while each slot holds its
 * body's own name.
 */
export function closureCallSlots(sec) {
  const ids = ctx.closure.summaryId
  if (!ids?.size) return
  const slotsOf = new Map()
  for (const [name, id] of ids) {
    if (id === undefined) return
    const slot = ctx.closure.table.indexOf(name)
    if (slot < 0) continue
    let list = slotsOf.get(id)
    if (!list) slotsOf.set(id, list = [])
    list.push(slot)
  }
  const tag = { enter: n => {
    if (n[0] !== 'call_indirect' || !n.closureIds) return
    const slots = []
    for (const id of n.closureIds) for (const s of slotsOf.get(id) ?? []) slots.push(s)
    n.slots = slots
  } }
  for (const fn of sec.funcs) walkAst(fn, tag)
  for (const fn of sec.start) walkAst(fn, tag)
}

// A body the dedup folds into an equal one runs as that one: each indirect
// call of the kept body lands where either's did. Equal bodies have their
// calls at the same places; a call with no slots of its own may land anywhere.
const mergeSlots = (kept, gone) => {
  if (!Array.isArray(kept) || !Array.isArray(gone)) return
  if (kept[0] === 'call_indirect' && kept.slots) kept.slots = gone.slots ? [...new Set([...kept.slots, ...gone.slots])] : null
  for (let i = 1; i < kept.length; i++) mergeSlots(kept[i], gone[i])
}

export function dedupClosureBodies(closureFuncs, sec) {
  if (closureFuncs.length <= 1) return
  // Rename-invariant rolling hash + exact compare on hash collision.
  // The previous key was JSON.stringify of every closure's fully-renamed tree
  // -- measured at 810.76 MB of transient string churn on the jz x jz
  // region-live self-compile, 99.2% of the buildStartFn window
  // (.work/evidence.md 2026-08-19 attribution verdict). The hash walk copies
  // no IR and hashes f64 words without formatting them; the exact comparator
  // runs only within a hash bucket. Bodies are one where every leaf is the
  // same value: the old key wrote undefined, null, NaN and the infinities all
  // as `null`, and -0 as 0, and took closures differing there for one.
  const localNamesOf = (fn) => {
    const names = new Map()
    walkAst(fn, { enter: node => {
      if ((node[0] === 'local' || node[0] === 'param') && typeof node[1] === 'string' && node[1][0] === '$' && !names.has(node[1]))
        names.set(node[1], names.size)
    } })
    return names
  }
  const hashOf = (fn, locals) => {
    const walk = (node, h) => {
      if (typeof node === 'string') {
        const ordinal = locals.get(node)
        if (ordinal !== undefined) return mix(mix(h, 5), ordinal)
        return mixStr(mix(h, 7), node)
      }
      if (node === undefined) return mix(h, -2)
      if (node === null) return mix(h, -3)
      if (typeof node === 'number') return mixNumber(h, node)
      if (typeof node === 'boolean') return mix(mix(h, 29), node ? 1 : 0)
      if (!Array.isArray(node)) return mixStr(mix(h, 17), String(node))
      h = mix(h, 19)
      for (const c of node) h = walk(c, h)
      return mix(h, 23)
    }
    let h = 0x811c9dc5 | 0
    for (let i = 2; i < fn.length; i++) h = walk(fn[i], h)
    return h
  }
  // A local's declaration ordinal gives its canonical name. Alpha-equivalent
  // trees have corresponding declarations, so hashing and exact equality can
  // share that one map instead of allocating a renaming map for each walk.
  const equalBodies = (fa, la, fb, lb) => {
    if (fa.length !== fb.length) return false
    const eq = (a, b) => {
      const as = typeof a === 'string', bs = typeof b === 'string'
      if (as || bs) {
        if (!as || !bs) return false
        const ra = la.get(a), rb = lb.get(b)
        return ra !== undefined || rb !== undefined ? ra === rb : a === b
      }
      const aa = Array.isArray(a), ba = Array.isArray(b)
      if (aa || ba) {
        if (!aa || !ba || a.length !== b.length) return false
        for (let i = 0; i < a.length; i++) if (!eq(a[i], b[i])) return false
        return true
      }
      return Object.is(a, b)
    }
    for (let i = 2; i < fa.length; i++) if (!eq(fa[i], fb[i])) return false
    return true
  }
  const buckets = new Map()  // hash -> [{ fn, locals, name }]
  // Keyed and valued by WAT names (`$c1` → `$c0`), so the module-wide rewrite
  // below looks up each `$`-string as is instead of slicing a copy of every
  // local, label and call target in the module.
  const redirect = new Map()
  for (const fn of closureFuncs) {
    const locals = localNamesOf(fn)
    const h = hashOf(fn, locals)
    const name = fn[1]
    let bucket = buckets.get(h)
    if (!bucket) buckets.set(h, bucket = [])
    let canonical = null
    for (const cand of bucket) {
      if (equalBodies(fn, locals, cand.fn, cand.locals)) { canonical = cand; break }
    }
    if (canonical) { redirect.set(name, canonical.name); mergeSlots(canonical.fn, fn) }
    else bucket.push({ fn, locals, name })
  }
  if (!redirect.size) return
  const kept = sec.funcs.filter(fn => {
    if (!Array.isArray(fn) || fn[0] !== 'func') return true
    return !(typeof fn[1] === 'string' && redirect.has(fn[1]))
  })
  // Retired onto walkAst (pipeline-minimality slice, `.work/archive/assemble-outliers.md`
  // §5): the hand-rolled recursion only ever rewrote bare `$name` STRING
  // children in place, never needed to see a node's own opcode slot as
  // anything but an inert string — an `enter` scan over every child
  // (including index 0, matching the original's unconditional loop; index 0
  // is always the opcode string here, never a redirect-map hit) is the same
  // single top-down pass, byte-identical.
  // The start function too: a direct call of a closure body (devirtClosureCalls)
  // may sit in the module's initialization.
  for (const fn of [...kept, ...(sec.start ?? [])]) walkAst(fn, { enter: n => {
    for (let i = 0; i < n.length; i++) {
      const c = n[i]
      if (typeof c === 'string' && c[0] === '$') {
        const target = redirect.get(c)
        if (target) n[i] = target
      }
    }
  } })
  // (what is known of a closure by its name is asked of the body that stands for it: compile/index.js)
  ctx.closure.merged = new Map([...redirect].map(([gone, kept]) => [gone.slice(1), kept.slice(1)]))
  // Table entries keep their bare-name contract.
  ctx.closure.table = ctx.closure.table.map(n => {
    const target = redirect.get(`$${n}`)
    return target ? target.slice(1) : n
  })
  // So do the arrows of a table called by index (ctx.scope.constFnArrays), whose
  // dispatch calls each by name after this (optimize/devirt.js devirtConstFnArrayCalls).
  for (const arrows of ctx.scope.constFnArrays?.values() ?? []) for (const a of arrows) {
    const target = redirect.get(`$${a.name}`)
    if (target) a.name = target.slice(1)
  }
  sec.funcs.length = 0
  sec.funcs.push(...kept)
}

/** The closure table's export, `__jz_table`, or none: none for the raw ABI,
 *  a target profile that calls exports only, and a fixed-memory module, whose
 *  proof bounds an indirect call by the table's entries (compile/func-inspect.js
 *  runtimeGraph): a table the host can write holds any function. */
export const closureTableExport = () =>
  ctx.transform.alloc === false || !ctx.transform.targetProfile.exportClosureTable || ctx.memory.fixed ? [] : [['export', '"__jz_table"']]

/**
 * Phase: closure-table finalize + ABI shrink.
 */
export function finalizeClosureTable(sec) {
  // callIndirectSeen: the TRUE fact — does ANYTHING in the actually-compiled,
  // reachability-resolved output really execute `call_indirect (type $ftN)`?
  // NEVER seeded by preserveClosureTable (unlike `indirectUsed` below): a WASM
  // table needs no type-section entry to be walked/called from OUTSIDE this
  // module (an embedder invoking exports.__jz_table.get(i)(...) doesn't touch
  // this module's own `call_indirect`), so keeping the table alive for an
  // external caller (preserveClosureTable's actual job) never implies `$ftN`
  // itself must exist — only an IN-MODULE call_indirect does. Drives $ftN's
  // presence in sec.types alone, at the end of this function, independent of
  // every other decision below (table/elem preservation, per-closure ABI
  // shrink) which legitimately DO stay gated on preserveClosureTable.
  const isCallIndirect = n => n[0] === 'call_indirect'
  let callIndirectSeen = sec.funcs.some(fn => some(fn, isCallIndirect))
  if (!callIndirectSeen) callIndirectSeen = sec.start.some(fn => some(fn, isCallIndirect))
  // Reached templates can be lazy (timer signatures depend on the settled
  // closure ABI). Resolve them before deciding whether the indirect type and
  // table are needed. The stdlib pull still realizes its templates after
  // allocator demand is settled.
  if (!callIndirectSeen) {
    resolveIncludes()
    for (const [name, tpl] of Object.entries(ctx.core.stdlib)) {
      if (!ctx.core.includes.has(name)) continue
      const text = typeof tpl === 'function' ? tpl() : tpl
      if (typeof text === 'string' && text.includes('call_indirect')) { callIndirectSeen = true; break }
    }
  }
  // indirectUsed: whether TABLE/ELEM/uniform-ABI must be preserved — real
  // call_indirect usage OR host:'wasi' preserveClosureTable's own reason
  // (an embedder may walk/call __jz_table from outside this module — see
  // callIndirectSeen's own doc for why that never implies $ftN must exist).
  const indirectUsed = callIndirectSeen || ctx.transform.targetProfile.preserveClosureTable
  // $ftN itself: present iff genuinely used, full stop — independent of every
  // branch below. Regressed 71 native tests once as a `.size`-on-ctx.closure.
  // types gate at the EARLIER push site (src/compile/index.js) that only
  // fired for a literally-minted closure, missing the generic-dynamic-dispatch
  // (tryGenericEmitter/tryDynamicPropCall) call_indirect users; then
  // regressed EVERY host:'wasi' compile once reverted to a bare module-loaded
  // truthiness check there, because preserveClosureTable used to also gate
  // OFF the $ftN-stripping `else` branch below, so wasi never reached it.
  // This is the one, sufficient, correctly-scoped fix: unconditional, driven
  // by callIndirectSeen alone, every host, every branch.
  if (!callIndirectSeen) sec.types = sec.types.filter(t => !(Array.isArray(t) && t[1] === '$ftN'))
  else if (!sec.types.some(t => Array.isArray(t) && t[1] === '$ftN')) {
    const params = [['param', 'f64'], ['param', 'i32']]
    for (let i = 0; i < (ctx.closure.width ?? MAX_CLOSURE_ARITY); i++) params.push(['param', 'f64'])
    if (ctx.closure.receiver) params.push(['param', 'f64'])
    sec.types.push(['type', '$ftN', ['func', ...params, ['result', 'f64']]])
  }
  if (indirectUsed) {
    if (!ctx.closure.table) ctx.closure.table = []
    sec.table = [['table', ...closureTableExport(), ctx.closure.table.length, 'funcref']]
    sec.elem = ctx.closure.table.length ? [['elem', ['i32.const', 0], 'func', ...ctx.closure.table.map(n => `$${n}`)]] : []
    return
  }
  sec.table = []
  sec.elem = []
  const W = ctx.closure.width ?? MAX_CLOSURE_ARITY
  const abiOf = new Map()
  for (const cb of (ctx.closure.bodies || [])) {
    const fixedN = cb.params.length - (cb.rest ? 1 : 0)
    abiOf.set(cb.name, {
      needEnv: cb.captures.length > 0 || cb.self != null,
      needArgc: !!cb.rest,
      usedSlots: cb.rest ? W : fixedN,
      rest: !!cb.rest,
    })
  }
  // IR arms may share one call node. Record it once before changing the ABI,
  // and keep supplied argument slots even when the body ignores them: their
  // evaluation can throw or mutate a value another argument/body reads.
  const calls = [], seen = new WeakSet()
  const collectCalls = node => walkAst(node, { exit: n => {
    if ((n[0] !== 'call' && n[0] !== 'return_call') || typeof n[1] !== 'string' || seen.has(n)) return
    const abi = abiOf.get(n[1].slice(1))
    if (!abi) return
    seen.add(n); calls.push(n)
    const argc = n[3]
    abi.usedSlots = Math.max(abi.usedSlots, argc?.[0] === 'i32.const' ? Math.min(W, Number(argc[1])) : W)
  } })
  for (const fn of sec.funcs) collectCalls(fn)
  for (const fn of sec.start) collectCalls(fn)
  for (const fn of sec.funcs) {
    if (!Array.isArray(fn) || fn[0] !== 'func') continue
    const fnName = typeof fn[1] === 'string' && fn[1][0] === '$' ? fn[1].slice(1) : null
    const abi = abiOf.get(fnName)
    if (!abi) continue
    for (let i = fn.length - 1; i >= 0; i--) {
      const node = fn[i]
      if (!Array.isArray(node) || node[0] !== 'param') continue
      const pname = node[1]
      if (pname === '$__env' && !abi.needEnv) fn.splice(i, 1)
      else if (pname === '$__argc' && !abi.needArgc) fn.splice(i, 1)
      else if (typeof pname === 'string' && pname.startsWith('$__a') && !abi.rest) {
        const idx = parseInt(pname.slice(4), 10)
        if (Number.isFinite(idx) && idx >= abi.usedSlots) fn.splice(i, 1)
      }
    }
  }
  for (const n of calls) {
    const abi = abiOf.get(n[1].slice(1)), newArgs = []
    if (abi.needEnv) newArgs.push(n[2])
    if (abi.needArgc) newArgs.push(n[3])
    for (let i = 0; i < abi.usedSlots; i++) newArgs.push(n[4 + i])
    if (ctx.closure.receiver) newArgs.push(n[4 + W])
    n.splice(2, n.length - 2, ...newArgs)
  }
}
