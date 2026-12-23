import { DBG_INVARIANTS, assertCtxInvariants } from '../../debug.js'
/**
 * Synthetic `$__start` function: building it (module-init IR,
 * schema-table/string-pool/typeof/closure-env-side-table setup) and
 * later simplifying it (hoisting single-assignment const globals out of it,
 * possibly deleting the whole start func once emptied).
 *
 * Split out of assemble.js (pipeline-minimality slice) — pure move, no
 * behavior change. See ../assemble.js for the stage contract and
 * `.work/archive/assemble-outliers.md` §4. `hoistConstGlobalInits` runs much later
 * in the real compile/index.js pipeline (after pullStdlib/optimizeModule),
 * but shares this file because both operate exclusively on `sec.start`'s
 * `$__start` function.
 */

import { ctx, inc, resolveIncludes, PTR, declGlobal } from '../../ctx.js'
import { T, walkAst, collectAssignedNames, beginAssignedMemo, endAssignedMemo } from '../../ast.js'
import { frameRoots } from '../../function.js'
import { analyzeValTypes, analyzeBody, findMutations } from '../../compile/analyze.js'
import { closureAssignedNames } from '../../compile/analyze-scans.js'
import { enterActiveFunction, restoreActiveFunction } from '../../compile/active-function.js'
import { enterPreparedFunction, functionPlanOf, publishPreparedFunctionPlan, retireFunctionPlan } from '../../compile/function-plan.js'
import { mintRepresentationPlan, representationProgramHasBigint } from '../../compile/representation-plan.js'
import { mintTypedStoragePlan } from '../../compile/typed-storage-plan.js'
import { emit, emitVoid } from '../../compile/emit.js'
import { staticArrayPtr, mkPtrIR, findBodyStart, extractF64Bits, asF64 } from '../../ir.js'
import { rowView, memberView, enumViewsOn, ownViewsOn, accessorTable } from '../../../module/schema.js'
import { strHashLiteral } from '../../../module/collection.js'
import { dataLen, dataAlign, dataPush, dataRecord, pushStaticSlots } from '../../static-data.js'

const normalizeEmittedIR = ir => !ir?.length ? [] : Array.isArray(ir[0]) ? ir : [ir]

// Reserve prepare-generated T-sentinel locals so emit-time temp names cannot
// collide with for-of/destructure scratch in the synthetic start frame.
function seedStartGeneratedLocals(body) {
  for (const [name, type] of analyzeBody(body).locals)
    if (name.includes(T) && !ctx.func.locals.has(name)) ctx.func.locals.set(name, type)
}

/** Publish the synthetic module-init FunctionPlan before any start IR emits. */
function analyzeStartForEmit(ast) {
  // Plan the complete emitted start body, preserving the imported AST nodes
  // that representation call/write edges are keyed by. No expression cloning.
  const body = ctx.module.moduleInits?.length ? ['{}', [';', ...ctx.module.moduleInits, ast]] : ast
  const start = { name: '__start', body }
  // What a declaration says of a module's name is no fact where a function or a closure writes the name.
  const writtenElsewhere = closureAssignedNames(body)
  for (const f of ctx.funcs.list) if (f.body && !f.raw) for (const root of frameRoots(f)) collectAssignedNames(root, writtenElsewhere)
  const previousFrame = enterActiveFunction(ctx, {
    sig: { name: '__start', params: [], results: [] },
    body,
    moduleScope: true,
    writtenElsewhere,
  })
  try {
    analyzeValTypes(ast)
    // ES per-iteration module-loop bindings captured by closures are genuine
    // __start locals. The mutated subset needs the same shared heap cell as a
    // function-loop capture; ordinary module globals must never be boxed here.
    if (ctx.scope.moduleLoopCaptured.size) {
      const mutated = new Set()
      findMutations(ast, ctx.scope.moduleLoopCaptured, mutated)
      if (ctx.module.moduleInits)
        for (const mi of ctx.module.moduleInits)
          findMutations(mi, ctx.scope.moduleLoopCaptured, mutated)
      for (const name of mutated)
        if (!ctx.func.boxed.has(name)) ctx.func.boxed.set(name, `${T}cell_${name}`)
    }
    // Build the cumulative module-init fact state in source order. BindingIds
    // make later-unit facts disjoint from earlier locals; the byte-identity
    // gate pins that planning all units first does not change prior emission.
    if (ctx.module.moduleInits) for (const mi of ctx.module.moduleInits) {
      analyzeValTypes(mi)
      seedStartGeneratedLocals(mi)
    }
    seedStartGeneratedLocals(ast)
    mintTypedStoragePlan(ctx, start, ctx.func.current, body, ctx.func.localReps)
    if (representationProgramHasBigint(ctx))
      mintRepresentationPlan(ctx, start, ctx.func.current, body, ctx.func.localReps)
    publishPreparedFunctionPlan(ctx, start, ctx.func)
    ctx.plans.start = start
    return start
  } finally {
    restoreActiveFunction(ctx, previousFrame)
  }
}

/** A view entry as one exact number: its slot, kind and setter slot + 1. */
const viewEntry = (e) => e.slot + e.kind * 2 ** 24 + (e.set + 1) * 2 ** 26

/** The views of the program's layouts a table holds (module/schema.js), else
 *  null: enumeration's (`__schema_view`) and property lookup's
 *  (`__schema_member_view`) when enumeration may meet one (enumViewsOn),
 *  own-name reflection's (`__schema_own_view`) when it may (ownViewsOn). */
function viewsOf(table = '__schema_view') {
  if (table === '__schema_own_view' ? !ownViewsOn() : !enumViewsOn()) return null
  const views = ctx.schema.list.map(names => table === '__schema_member_view' ? memberView(names) : rowView(names, table === '__schema_own_view'))
  return views.some(Boolean) ? views : null
}
/** The view tables the program reads: enumeration's, and the others where code reads them. */
const viewTables = () => ['__schema_view', ...['__schema_own_view', '__schema_member_view'].filter(t => ctx.scope.globals.has(t) || accessorTable() === t)]

/** Bind `__schema_view` to the view table at `off` in static data. */
function viewTable(off, table = '__schema_view') {
  if (!ctx.scope.globals.has(table)) declGlobal(table, 'i32')
  ctx.scope.globals.get(table).init = off
  ;(ctx.runtime.staticI32GlobalInits ??= []).push(table)
}

/** The view table built at start (the schema table's own fallback): `n`
 *  zeroed entries, a view's keys and map stored at its layout's. */
function viewInitIR(views, n, table = '__schema_view') {
  const vtbl = `${T}vtbl`, varr = `${T}varr`
  ctx.func.locals.set(vtbl, 'i32')
  ctx.func.locals.set(varr, 'i32')
  inc('__alloc', '__alloc_hdr', '__mkptr')
  if (!ctx.scope.globals.has(table)) declGlobal(table, 'i32')
  const ir = [
    ['local.set', `$${vtbl}`, ['call', '$__alloc', ['i32.const', n * 16]]],
    ['memory.fill', ['local.get', `$${vtbl}`], ['i32.const', 0], ['i32.const', n * 16]],
    ['global.set', `$${table}`, ['local.get', `$${vtbl}`]]]
  const array = (vals, at) => {
    ir.push(['local.set', `$${varr}`, ['call', '$__alloc_hdr', ['i32.const', vals.length], ['i32.const', vals.length]]])
    vals.forEach((v, k) => ir.push(['f64.store', ['i32.add', ['local.get', `$${varr}`], ['i32.const', k * 8]], v]))
    ir.push(['f64.store', ['i32.add', ['local.get', `$${vtbl}`], ['i32.const', at]], mkPtrIR(PTR.ARRAY, 0, ['local.get', `$${varr}`])])
  }
  views.forEach((v, s) => {
    if (!v) return
    array(v.map(e => asF64(emit(['str', String(e.key)]))), s * 16)
    array(v.map(e => ['f64.const', viewEntry(e)]), s * 16 + 8)
  })
  return ir
}

/** Schema name-table init: static data-segment layout when every key folds
 *  to a constant, else a runtime alloc+store fallback. Collect step
 *  (buildStartFn splices the returned IR at a fixed position — pipeline-
 *  minimality slice, `.work/archive/assemble-outliers.md` §5).
 */
function buildSchemaInit() {
  const schemaInit = []
  const hasJpObj = ctx.core.includes.has('__jp_obj') || ctx.core.includes.has('__jp')
  const hasStringify = ctx.core.includes.has('__stringify')
  // Empty object literals register a `[]` schema so their schemaId indexes a
  // valid list entry. But __dyn_get already guards `$__schema_tbl == 0`, so a
  // table holding only empty schemas is pure dead weight there. __json_obj has
  // no such guard — it must read the table whenever stringify is in play.
  const tblConsumed = hasStringify ||
    // Inline readers (object.js enumeration scaffolds) — no named helper to count.
    ctx.runtime.schemaTblConsumed ||
    ctx.core.includes.has('__obj_clone') ||
    ctx.core.includes.has('__dyn_get') ||
    ctx.core.includes.has('__dyn_get_t') ||
    ctx.core.includes.has('__dyn_get_t_h') ||
    ctx.core.includes.has('__dyn_get_t_hm') ||
    ctx.core.includes.has('__dyn_has') ||
    ctx.core.includes.has('__dyn_get_expr_t_h') ||
    ctx.core.includes.has('__dyn_get_any') ||
    ctx.core.includes.has('__dyn_get_any_t') ||
    ctx.core.includes.has('__dyn_get_any_t_h') ||
    ctx.core.includes.has('__dyn_get_expr') ||
    ctx.core.includes.has('__dyn_get_expr_t') ||
    ctx.core.includes.has('__dyn_get_or') ||
    // Runtime-key writes and deletes must update a matching fixed schema slot,
    // or later static reads see the old value. Both helpers gate that update on
    // `$__schema_tbl != 0`, so modules with no dynamic reads still need the table.
    // needsSchemaTbl below skips it when every schema is empty.
    (ctx.core.includes.has('__dyn_set') || ctx.core.includes.has('__dyn_set_own')) || ctx.core.includes.has('__dyn_del')
  const needsSchemaTbl = (ctx.schema.list.length && tblConsumed &&
    (hasStringify || ctx.schema.list.some(s => s.length > 0))) ||
    hasJpObj
  if (needsSchemaTbl) {
    const nSchemas = ctx.schema.list.length
    // The side tables (the key index, the views) hold a row per layout laid out
    // here and none for one JSON.parse registers past them: their readers ask
    // `sid < __schema_rows` (module/schema.js schemaRows) before indexing.
    declGlobal('__schema_rows', 'i32', nSchemas, { mut: false })
    const runtimeReserve = hasJpObj ? 256 : 0
    if (runtimeReserve) {
      declGlobal('__schema_cap', 'i32')
      ctx.scope.globals.get('__schema_cap').init = nSchemas + runtimeReserve
    }
    // Pre-eval tier 2: the schema NAME TABLE is compile-time data — every key is a
    // static string literal, every keys-array a constant, the table an array of
    // constant boxed pointers. Lay it out in the data segment (staticArrayPtr per
    // schema + one slot run for the table incl. a zeroed runtime reserve) and bake
    // __schema_tbl/__schema_next as GLOBAL INITS: zero init code, and the reserve
    // (JSON.parse-registered runtime schemas) lives in writable data the globals
    // sweep correctly rewinds at _clear (runtime schemas are round state).
    //
    // `tblConsumed` (above) is a whole-program "might some dynamic dispatch need
    // ANY schema's key array" decision — coarser than what any later pass proves.
    // A schema minted only because an opaque `.length`/property-dispatch site was
    // VISITED here (e.g. module/core.js's emitLengthAccess, before narrowing/
    // devirtualization resolve the receiver's real type) can end up with NO
    // surviving reader at all once optimizeModule/treeshake finish — every key
    // string this loop interns for such a schema would otherwise leak into the
    // data segment unconditionally. Record the byte span this whole table
    // construction owns (every nested key array, chained off ONE `__schema_tbl`
    // global) so stripDeadInternedSpans can reclaim it from the tail once real
    // reachability is known. Skipped under `runtimeReserve`: JSON.parse can write
    // a NEW schema pointer into a reserved slot past `nSchemas` at RUNTIME, a
    // write this static liveness scan can't see — reclaiming there could orphan
    // a slot a live runtime write still depends on.
    const schemaDataStart = dataLen()
    let staticBits = ctx.memory.shared ? null : []
    if (staticBits) for (const keys of ctx.schema.list) {
      const bits = keys.map(k => extractF64Bits(asF64(emit(['str', String(k)]))))
      if (bits.some(b => b == null)) { staticBits = null; break }
      staticBits.push(extractF64Bits(staticArrayPtr(bits)))
    }
    if (staticBits) {
      // Speed mode: a key index for every schema wide enough that the slot
      // search's linear scan costs (module/collection.js __schema_slot): an
      // open-addressed table of (slot << 32 | key hash) words behind a capacity
      // word, the same hash the runtime computes for the key string. The
      // per-schema table stores each index's offset relative to itself, so a
      // stripped data prefix moves both together; a runtime-registered schema
      // has no row (`__schema_rows`) and keeps the scan.
      let idxRel = null
      if (!ctx.transform.optimize?.leanRuntime && ctx.schema.list.some(keys => keys.length >= 8)) {
        const idxOffs = ctx.schema.list.map(keys => {
          if (keys.length < 8) return 0
          let cap = 8
          while (cap < keys.length * 2) cap <<= 1
          const bytes = new Uint8Array(8 + cap * 8), table = new DataView(bytes.buffer)
          table.setUint32(0, cap, true)
          keys.forEach((k, slot) => {
            const h = strHashLiteral(String(k)) >>> 0
            let i = h & (cap - 1)
            while (table.getUint32(8 + i * 8, true) || table.getUint32(12 + i * 8, true)) i = (i + 1) & (cap - 1)
            table.setUint32(8 + i * 8, h, true)
            table.setUint32(12 + i * 8, slot, true)
          })
          dataAlign(8)
          const off = dataLen()
          dataPush(bytes)
          return off
        })
        const idxBase = dataLen()
        const bytes = new Uint8Array(idxOffs.length * 8), offsets = new DataView(bytes.buffer)
        for (let i = 0; i < idxOffs.length; i++) if (idxOffs[i]) {
          offsets.setInt32(i * 8, idxOffs[i] - idxBase, true)
          offsets.setInt32(i * 8 + 4, -1, true) // every index precedes this table
        }
        dataPush(bytes)
        idxRel = idxBase
        if (!ctx.scope.globals.has('__schema_idx')) declGlobal('__schema_idx', 'i32')
        ctx.scope.globals.get('__schema_idx').init = idxRel
        ;(ctx.runtime.staticI32GlobalInits ??= []).push('__schema_idx')
      }
      const tblOff = pushStaticSlots([...staticBits, ...Array(runtimeReserve).fill('0x0000000000000000')])
      // The consumers declGlobal '__schema_tbl' lazily at TEMPLATE EXPANSION
      // (pullStdlib) — AFTER this runs. Declare it here so the static offset
      // lands as the initializer instead of silently missing a not-yet-declared
      // global (which then defaulted 0 and the `$__schema_tbl == 0` guards
      // disabled the whole schema arm — for-in enumerated zero keys).
      if (!ctx.scope.globals.has('__schema_tbl')) declGlobal('__schema_tbl', 'i32')
      const tblG = ctx.scope.globals.get('__schema_tbl')
      if (tblG) tblG.init = tblOff
      // Raw-i32 global init pointing into static data: stripStaticDataPrefix
      // patches BOXED slots via staticPtrSlots, but a global's declared init
      // needs its own shift (same as __internBase's bespoke re-declare).
      ;(ctx.runtime.staticI32GlobalInits ??= []).push('__schema_tbl')
      if (!runtimeReserve && dataLen() > schemaDataStart) {
        ctx.runtime.reclaimSpans.push({ global: '__schema_tbl', start: schemaDataStart, end: dataLen() })
        dataRecord(schemaDataStart, dataLen(), false)
      }
      // Enumeration views (module/schema.js rowView) beside the table: per
      // schema, its view keys and its map (viewEntry, one number a position),
      // both boxed static arrays; zeros for a layout without one. A span of
      // their own: the host reads them without the table (interop decoding
      // through __view_data), and a live view span keeps the table before it.
      for (const table of viewTables()) {
        const views = viewsOf(table)
        if (views) {
          const zero = '0x0000000000000000', viewDataStart = dataLen()
          const keyBits = views.map(v => v?.map(e => extractF64Bits(asF64(emit(['str', String(e.key)])))))
          if (keyBits.every(k => !k || k.every(b => b != null))) {
            const slots = views.flatMap((v, s) => v ? [extractF64Bits(staticArrayPtr(keyBits[s])),
              extractF64Bits(staticArrayPtr(v.map(e => extractF64Bits(['f64.const', viewEntry(e)]))))] : [zero, zero])
            viewTable(pushStaticSlots(slots), table)
            if (!runtimeReserve && dataLen() > viewDataStart) {
              ctx.runtime.reclaimSpans.push({ global: table, start: viewDataStart, end: dataLen() })
              dataRecord(viewDataStart, dataLen(), false)
            }
          } else schemaInit.push(...viewInitIR(views, nSchemas, table))
        }
      }
      if (runtimeReserve) {
        if (!ctx.scope.globals.has('__schema_next')) declGlobal('__schema_next', 'i32')
        const nextG = ctx.scope.globals.get('__schema_next')
        if (nextG) nextG.init = nSchemas
      }
    } else {
      const stbl = `${T}stbl`
      const sarr = `${T}sarr`
      ctx.func.locals.set(stbl, 'i32')
      ctx.func.locals.set(sarr, 'i32')
      inc('__alloc', '__alloc_hdr', '__mkptr')
      schemaInit.push(
        ['local.set', `$${stbl}`, ['call', '$__alloc', ['i32.const', (nSchemas + runtimeReserve) * 8]]],
        ['global.set', '$__schema_tbl', ['local.get', `$${stbl}`]])
      if (runtimeReserve) {
        schemaInit.push(['global.set', '$__schema_next', ['i32.const', nSchemas]])
      }
      for (let s = 0; s < nSchemas; s++) {
        const keys = ctx.schema.list[s]
        const n = keys.length
        schemaInit.push(
          ['local.set', `$${sarr}`, ['call', '$__alloc_hdr', ['i32.const', n], ['i32.const', n]]])
        for (let k = 0; k < n; k++)
          schemaInit.push(
            ['f64.store', ['i32.add', ['local.get', `$${sarr}`], ['i32.const', k * 8]],
              emit(['str', String(keys[k])])])
        schemaInit.push(
          ['f64.store', ['i32.add', ['local.get', `$${stbl}`], ['i32.const', s * 8]],
            mkPtrIR(PTR.ARRAY, 0, ['local.get', `$${sarr}`])])
      }
      for (const table of viewTables()) {
        const views = viewsOf(table)
        if (views) schemaInit.push(...viewInitIR(views, nSchemas, table))
      }
    }
  }
  return schemaInit
}

/** The record layouts' name table (module/collection/record.js `$__rec_tbl`):
 *  per layout a static array of its names, laid out where a helper reads it. */
function buildRecordTable() {
  const list = ctx.runtime.records?.list
  if (!list?.length || !(ctx.core.includes.has('__rec_slot') || ctx.core.includes.has('__rec_hash'))) return
  const start = dataLen()
  const slots = list.map(names => {
    const bits = names.map(k => extractF64Bits(asF64(emit(['str', k]))))
    if (bits.some(b => b == null)) throw Error(`record layout {${names.join(', ')}}: a name without static bits`)
    return extractF64Bits(staticArrayPtr(bits))
  })
  const off = pushStaticSlots(slots)
  if (!ctx.scope.globals.has('__rec_tbl')) declGlobal('__rec_tbl', 'i32')
  ctx.scope.globals.get('__rec_tbl').init = off
  ;(ctx.runtime.staticI32GlobalInits ??= []).push('__rec_tbl')
  ctx.runtime.reclaimSpans.push({ global: '__rec_tbl', start, end: dataLen() })
  dataRecord(start, dataLen(), false)
}

export function buildStartFn(ast, sec, closureFuncs, compilePendingClosures) {
  const start = analyzeStartForEmit(ast)
  const startPlan = functionPlanOf(ctx, start)
  const outerFrame = enterPreparedFunction(ctx, startPlan)
  try {
  const moduleInits = []
  let init
  beginAssignedMemo()
  try {
  if (ctx.module.moduleInits) for (const mi of ctx.module.moduleInits) {
    ctx.func.repsFrozen = true
    if (DBG_INVARIANTS) assertCtxInvariants(ctx, 'pre-emit')
    // Statement context, like the entry program below: a module init whose
    // last statement is an assignment must not leave its value on the stack.
    moduleInits.push(...normalizeEmittedIR(emitVoid(mi)))
  }
  // __start has no result: emit the top-level program in void context so a
  // single bare expression cannot leave a value on the start stack.
  ctx.func.repsFrozen = true
  if (DBG_INVARIANTS) assertCtxInvariants(ctx, 'pre-emit')
  init = emitVoid(ast)
  } finally { endAssignedMemo() }
  ctx.func.repsFrozen = false
  ctx.func.atModuleScope = false

  // Module-scope object literals can create closure bodies while `emit(ast)`
  // runs. Those late closures may pull in stdlib helpers (notably JSON.parse)
  // that affect __start setup, so flush them before deciding which runtime
  // tables __start must initialize. Closure plans transfer their complete
  // prepared records, so no selected-field snapshot is needed here.
  const beforeLateClosures = closureFuncs.length
  compilePendingClosures()

  // An object literal's accessor: the host decodes such an object through the
  // data copy the module exports (collection.js __view_data), which reads the
  // schema and view tables.
  if (viewsOf()?.some((view, sid) => view && !ctx.schema.regexSids.has(sid))) { inc('__view_data'); ctx.runtime.schemaTblConsumed = true }

  // Runtime tables serve transitive helpers too (for example hash_set's
  // dynamic object-store fallback), not just the helpers emission called.
  // Defer template realization so dead helper constants remain reclaimable.
  resolveIncludes(false)
  const schemaInit = buildSchemaInit()
  buildRecordTable()

  const typeofInit = []
  if (ctx.runtime.typeofStrs) {
    for (const s of ctx.runtime.typeofStrs)
      typeofInit.push(['global.set', `$__tof_${s}`, emit(['str', s])])
  }

  const wasiTimers = ctx.core.includes.has('__timer_init')
  if (moduleInits.length || init?.length || schemaInit.length || typeofInit.length || wasiTimers) {
    const initIR = normalizeEmittedIR(init)
    const startFn = ['func', '$__start']
    for (const [l, t] of ctx.func.locals) startFn.push(['local', `$${l}`, t])
    startFn.push(...typeofInit, ...schemaInit,
      ...(wasiTimers ? [['call', '$__timer_init']] : []),
      ...moduleInits, ...initIR,
    )
    sec.start.push(startFn, ['start', '$__start'])
  }

  compilePendingClosures()
  if (closureFuncs.length > beforeLateClosures)
    sec.funcs.unshift(...closureFuncs.slice(beforeLateClosures))
  } finally {
    retireFunctionPlan(ctx, start, startPlan)
    restoreActiveFunction(ctx, outerFrame)
  }
}

/**
 * Hoist constant global initializers out of `__start` into immutable inline decls.
 *
 * A top-level `const x = <constant>` for a non-numeric value (atom `true`/`null`/
 * `undefined`/`NaN`, an SSO or static-string NaN-box, a folded pointer) emits a
 * `(global.set $x (f64.const …))` into `__start`, because only *numeric* consts are
 * folded ahead of emit. But the value is a compile-time constant, so it belongs in
 * the decl itself — `(global $x f64 (f64.const …))` — exactly like the numeric path.
 * That drops the store, and when it empties `__start` the start function and its
 * directive go too. Gated to single-assignment user `const`s so we never freeze a
 * binding something else writes.
 */
export function hoistConstGlobalInits(sec) {
  const startFn = sec.start.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$__start')
  if (!startFn) return
  // Keep the constant expression, including schema liveness, when moving it.
  // A pointer-ABI global narrowed from a folded NaN-box pointer carries
  // `i32.wrap_i64(i64.reinterpret_f64(f64.const nan:0x…))`: the box's low word.
  const constInit = (c, type) => {
    if (!Array.isArray(c)) return null
    if (c[0] === `${type}.const`) return c
    // Another binding's value, once that one is declared with its constant (a
    // view of a static typed array's whole buffer has the array's address).
    if (c[0] === 'global.get' && typeof c[1] === 'string') {
      const src = c[1].slice(1), g = ctx.scope.globals.get(src)
      if (!g || g.mut || (ctx.scope.globalTypes.get(src) ?? g.type) !== type) return null
      if (!Array.isArray(g.init)) return typeof g.init === 'number' ? [`${type}.const`, g.init] : null
      if (g.init[0] !== `${type}.const`) return null
      const init = g.init.slice()
      if (g.init.schemaSid != null) init.schemaSid = g.init.schemaSid
      return init
    }
    if (type === 'i32' && c[0] === 'i32.wrap_i64' && Array.isArray(c[1]) && c[1][0] === 'i64.reinterpret_f64'
        && Array.isArray(c[1][1]) && c[1][1][0] === 'f64.const'
        && typeof c[1][1][1] === 'string' && c[1][1][1].startsWith('nan:0x')) {
      const init = ['i32.const', Number(BigInt(c[1][1][1].slice(4)) & 0xFFFFFFFFn) | 0]
      if (c[1][1].schemaSid != null) init.schemaSid = c[1][1].schemaSid
      return init
    }
    return null
  }
  const writes = new Map()
  const scan = (node) => {
    if (node[0] === 'global.set' && typeof node[1] === 'string') writes.set(node[1], (writes.get(node[1]) || 0) + 1)
  }
  for (const arr of [sec.funcs, sec.stdlib, sec.start]) for (const fn of arr) walkAst(fn, { enter: scan })
  // Until nothing moves: a binding that reads another's constant follows it.
  for (let moved = true; moved;) {
    moved = false
    for (let i = startFn.length - 1; i >= findBodyStart(startFn); i--) {
      const stmt = startFn[i]
      if (!Array.isArray(stmt) || stmt[0] !== 'global.set' || writes.get(stmt[1]) !== 1) continue
      const name = typeof stmt[1] === 'string' && stmt[1][0] === '$' ? stmt[1].slice(1) : null
      const g = name && ctx.scope.globals.get(name)
      const c = stmt[2]
      if (!g || !g.mut || !ctx.scope.consts?.has(name) || !ctx.scope.userGlobals?.has(name)) continue
      const init = constInit(c, g.type)
      if (init == null) continue
      ctx.scope.globals.set(name, { ...g, mut: false, init })
      startFn.splice(i, 1)
      moved = true
    }
  }
  // Hoisting can empty `__start`. The O2 watr pass prunes a bodyless start, but at
  // O0/O1 nothing else does — drop it (func + directive) here so a const-only module
  // carries no start at all. A body reduced to ONLY the `__heap_reset` capture
  // (injected before this hoist ran) counts as empty too: with every init store
  // folded away, nothing allocated, so the capture would store exactly the
  // data-end seed `__heap_reset` already declares — tier-2 static-tree modules
  // ship with no start section at all.
  const bs = findBodyStart(startFn)
  const captureOnly = startFn.length - bs === 1 &&
    Array.isArray(startFn[bs]) && startFn[bs][0] === 'global.set' && startFn[bs][1] === '$__heap_reset'
  if (bs >= startFn.length || captureOnly)
    for (let j = sec.start.length - 1; j >= 0; j--)
      if (Array.isArray(sec.start[j]) && sec.start[j][1] === '$__start') sec.start.splice(j, 1)
}
