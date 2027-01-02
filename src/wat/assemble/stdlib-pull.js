/**
 * Stdlib template realization, reachability over the compiled output,
 * the late f64x2-vectorizer stdlib top-up, and the main
 * pull-stdlib-and-decide-memory/allocator phase that rides on all three.
 *
 * Split out of assemble.js (pipeline-minimality slice) — pure move, no
 * behavior change. See ../assemble.js for the stage contract and
 * `.work/archive/assemble-outliers.md` §4. `syncImports` (host-import merge, runs
 * just before `pullStdlib` — compile/index.js:2892/2991) shares this file as
 * a small `sec.imports`/`sec.stdlib` bookkeeping sibling with no other
 * natural home.
 */

import parseWat from 'watr/parse'
import { ctx, inc, resolveIncludes, err, declGlobal } from '../../ctx.js'
import { walkAst, some } from '../../ast.js'
import { isStartLoop } from '../../function.js'
import { dataAlign, dataPush, dataLen, strPoolLen } from '../../static-data.js'
import { MEM_OPS, findBodyStart } from '../../ir.js'
import { catchErrorFunc } from '../../ir/sentinels.js'
import { errorCodeOf, errorCodesIn } from '../../../err-codes.js'
import { DYN_CACHE_EMPTY, LOOP, LOOP_RECORD } from '../../../layout.js'
import { installHelperCounters, instrumentHelperCounter } from '../../helper-counters.js'
import { ROOT_LOG_BYTES } from '../../../module/core/reach.js'
import { bareTableBytes } from '../../../module/core/bare.js'
import { compactOn, gcTableBytes, declarePin, declareSites, stubLogBytes } from '../../../module/core/compact.js'
import { quietLoops } from '../../optimize/quiet-loops.js'

// Each helper is parsed once into its owned, mutable IR. Late SIMD helpers
// are parsed only when absent from the assembled module. Generated templates
// have no user source locations to retain.
const parseTemplate = src => parseWat(src, { loc: false })

/** The names the emitted code reaches by itself, in the order it names them: its
 *  `call`/`return_call`/`ref.func` sites in the user funcs and `__start`, then the
 *  closure table's bare `$fn` refs. */
function codeSeeds(sec) {
  const seeds = []
  const scanIR = (node) => {
    if ((node[0] === 'call' || node[0] === 'return_call' || node[0] === 'ref.func') &&
        typeof node[1] === 'string' && node[1][0] === '$') seeds.push(node[1].slice(1))
  }
  for (const fn of sec.funcs) walkAst(fn, { enter: scanIR })
  for (const fn of sec.start) walkAst(fn, { enter: scanIR })
  for (const e of sec.elem)               // closure table: bare `$fn` func refs
    if (Array.isArray(e)) for (const c of e) if (typeof c === 'string' && c[0] === '$') seeds.push(c.slice(1))
  return seeds
}

/**
 * Stdlib funcs actually reachable from the emitted program. Seeds from real
 * `call`/`return_call`/`ref.func` sites in the user funcs, `__start`, and the elem
 * table, then closes transitively over the stdlib call graph (each reached helper's
 * template references). Conservative by construction — a template `$__foo` in a
 * feature-dead branch is kept, never dropped — so it's safe to gate inclusion and the
 * memory/allocator decision on it. An eagerly-`inc`'d helper that nothing calls is
 * absent, which is the whole point.
 */
function reachableStdlib(sec, seeds = codeSeeds(sec)) {
  const stdlib = ctx.core.stdlib
  const reach = new Set(), stack = []
  // Track every reached name (module-namespace `math.sin` included), but only follow
  // those with a stdlib template. Names match `$foo`, `$__foo`, `$math.sin` — the
  // dotted module funcs are the ones the `$__`-only regex used to miss, pruning live code.
  const add = (name) => { if (!reach.has(name)) { reach.add(name); if (stdlib[name] != null) stack.push(name) } }
  for (const name of seeds) add(name)
  // A stdlib func that self-exports (`(export "__invoke_closure")`) is a host-facing
  // entry point — the JS host calls it directly, so it's a root even when nothing in
  // the wasm calls it. Mirrors treeshake's inline-export rooting.
  for (const n of ctx.core.includes) {
    const v = stdlib[n]
    let t = ''
    try { t = typeof v === 'function' ? v() : v } catch { t = '' }
    if (typeof t === 'string' && t.includes('(export "')) add(n)
  }
  while (stack.length) {
    const v = stdlib[stack.pop()]
    let text = ''
    try { text = typeof v === 'function' ? v() : v } catch { text = '' }
    if (typeof text === 'string') for (const ref of text.match(/\$[A-Za-z_][A-Za-z0-9_.\uE000-\uE0FF]*/g) || []) add(ref.slice(1))
  }
  return reach
}

// The f64x2 stdlib mirrors the lane vectorizer (optimize/vectorize.js) injects in the LATE 'post'
// pass — after the stdlib was pulled + treeshaken. Keep in sync with that pass's call-rewrite map
// (PPC_CALL2). These are the ONLY helpers appendLateStdlib may add; restricting to them avoids
// touching helpers that live in other module sections (ext-stdlib, imports) where a blind
// referenced-but-absent scan would wrongly re-append and duplicate them.
const LATE_VEC_HELPERS = new Set(['math.sin2', 'math.cos2', 'math.pow2', 'math.atan2_2', 'math.hypot_2', 'math.log_v', 'math.exp_v', 'math.exp2_v', 'math.cbrt_v', 'math.pow_fifths_v', 'math.fifthroot_v', 'math.pow_b_v', 'math.sign_v', '__rem_v',
  // math.pow_fold (scalar) is normally eager-included by emitPow's own const-exponent fold (which
  // always `inc()`s it before the vectorizer ever runs, under optimize.crPow — see module/math.js).
  // It's ALSO listed here for the one path where that eager inc doesn't fire: a genuine runtime
  // $math.pow(x,y) whose y is proven constant only during vectorization (vectorize.js's
  // `$math.pow(x,c)` lift) — that rewrite calls pow_fold_v directly, so pow_fold_v's own
  // dependency needs the same fixpoint append. Both only ever exist in the stdlib under crPow.
  'math.pow_fold_v', 'math.pow_fold'])

// A late pass can reference one of the f64x2 mirrors that wasn't present when the stdlib was first
// assembled. Append any referenced-but-missing mirror body (fixpoint over their own calls, though
// the trig mirrors call nothing). moduleArr is mutated in place; non-mirror references are left for
// watr to resolve (a genuine missing helper is the kernel's own pull, already satisfied).
export function appendLateStdlib(moduleArr, pushTarget = moduleArr) {
  const stdlib = ctx.core.stdlib
  const have = new Set()
  for (const n of moduleArr) if (Array.isArray(n) && n[0] === 'func' && typeof n[1] === 'string') have.add(n[1])
  let added = true
  while (added) {
    added = false
    const refs = new Set()
    const scan = (n) => { if ((n[0] === 'call' || n[0] === 'return_call' || n[0] === 'ref.func') && typeof n[1] === 'string' && n[1][0] === '$') refs.add(n[1]) }
    for (const n of moduleArr) walkAst(n, { enter: scan })
    for (const ref of refs) {
      const name = ref.slice(1)
      if (have.has(ref) || !LATE_VEC_HELPERS.has(name) || stdlib[name] == null) continue
      const node = parseTemplate(typeof stdlib[name] === 'function' ? stdlib[name]() : stdlib[name])
      const body = node[0] === 'module' ? node[1] : node
      pushTarget.push(body)
      // Keep the scan array in sync so the fixpoint can resolve a mirror that itself
      // calls another mirror (cbrt_v → log_v/exp_v). When pushTarget IS moduleArr the
      // single push already did this.
      if (pushTarget !== moduleArr) moduleArr.push(body)
      have.add(ref)
      added = true
    }
  }
}

/** Size tier: a stdlib twin (a body specialized by a call-site fact) whose general
 *  form the program reaches anyway, from its own code or through a helper it
 *  calls (`__add_slow`'s concatenation), is one body too many. Redirect its
 *  user-code calls to the nearest reachable general form (bridge.js general());
 *  the reachability pass below then drops the twin. Template-internal
 *  references stay as written. A general form may take its operands in another
 *  form: its entry `{ name, adapt }` rewrites the call (`adapt(call)` returns the
 *  call the next redirect reads). Twins whose entries name one `family` stand
 *  for it together: two of them reached reach their family's form, one body for
 *  both. */
function collapseTwins(sec) {
  const generalOf = ctx.core.stdlibGeneral
  const refs = new Set()
  const scan = (n) => { if ((n[0] === 'call' || n[0] === 'return_call') && typeof n[1] === 'string' && n[1][0] === '$') refs.add(n[1].slice(1)) }
  for (const fn of sec.funcs) walkAst(fn, { enter: scan })
  for (const fn of sec.start) walkAst(fn, { enter: scan })
  const reached = reachableStdlib(sec)
  const entry = (g) => typeof g === 'string' ? { name: g } : g
  const families = new Map()
  for (const twin in generalOf) if (refs.has(twin)) for (const g of generalOf[twin]) {
    const e = entry(g)
    if (e.family) families.set(e.family, (families.get(e.family) ?? 0) + 1)
  }
  for (const [family, n] of families) if (n > 1 && ctx.core.stdlib[family] != null) reached.add(family)
  const to = new Map()
  for (const twin in generalOf) {
    if (!refs.has(twin)) continue
    const g = generalOf[twin].map(entry).find(e => reached.has(e.name))
    if (g) to.set('$' + twin, g)
  }
  if (!to.size) return
  const rewrite = (n) => {
    if (n[0] !== 'call' && n[0] !== 'return_call') return
    for (let c = n, seen = 0; to.has(c[1]) && seen < 8; seen++) {
      const g = to.get(c[1])
      c[1] = '$' + g.name
      if (g.adapt) c = g.adapt(c)
    }
  }
  for (const fn of sec.funcs) walkAst(fn, { enter: rewrite })
  for (const fn of sec.start) walkAst(fn, { enter: rewrite })
}

/** The catch decoder's arms (ir/sentinels.js catchErrorFunc): one per error code
 *  the code the program runs can raise, its own functions' and the helpers they
 *  reach, the decoder aside. Its arms allocate, which may reach a helper raising
 *  one more code (the allocator's out-of-memory): the codes grow to a fixpoint.
 *  Before the shared string pool is finalized: the arms intern their messages.
 *  An arm whose raise the passes then prove dead goes at link (link/throw-runtime.js
 *  pruneCatchArms). */
function catchErrorArms(sec) {
  const own = new Set()
  const scanIR = (node) => { for (const x of node) { const code = typeof x === 'string' ? errorCodeOf(x) : -1; if (code >= 0) own.add(code) } }
  for (const fn of sec.funcs) walkAst(fn, { enter: scanIR })
  for (const fn of sec.start) walkAst(fn, { enter: scanIR })
  // (the code it reaches by itself is the same each round: the decoder is the stdlib's)
  const seeds = codeSeeds(sec)
  const raised = () => {
    const codes = new Set(own)
    for (const name of reachableStdlib(sec, seeds)) {
      if (name === '__catch_error') continue
      const v = ctx.core.stdlib[name]
      let text = ''
      try { text = typeof v === 'function' ? v() : v } catch { text = '' }
      if (typeof text === 'string') errorCodesIn(text, codes)
    }
    return codes
  }
  for (let codes = raised(), n = -1; codes.size !== n; codes = raised()) {
    n = codes.size
    ctx.core.stdlib.__catch_error = catchErrorFunc(codes)
  }
}

/**
 * Phase: pull stdlib + memory.
 */
export function pullStdlib(sec) {
  installHelperCounters()
  resolveIncludes()
  if (ctx.core.includes.has('__catch_error')) catchErrorArms(sec)
  // (a template names layouts of its own, the class of an error it throws, once the table of names is laid: the ids
  // JSON.parse gives the layouts it meets start past those too)
  const nextLayout = ctx.scope.globals.get('__schema_next')
  if (nextLayout) nextLayout.init = ctx.schema.list.length
  // Helper templates can intern literals. Finalize the shared pool after
  // their realization, before reachability and the post-init heap snapshot.
  if (strPoolLen()) {
    const total = strPoolLen()
    let start = sec.start.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$__start')
    if (!start) sec.start.push(start = ['func', '$__start'], ['start', '$__start'])
    start.splice(findBodyStart(start), 0,
      ['global.set', '$__strBase', ['call', '$__alloc', ['i32.const', total]]],
      ['memory.init', '$__strPool', ['global.get', '$__strBase'], ['i32.const', 0], ['i32.const', total]],
      ['data.drop', '$__strPool'])
  }
  if (ctx.transform.optimize?.leanRuntime) collapseTwins(sec)

  // Reachability, not inclusion, decides what the output needs. `ctx.core.includes`
  // accumulates everything a module *might* use (eager module-load `inc`s + transitive
  // deps), but a const array / static string literal calls none of it. So we seed from
  // the actual call sites in the emitted funcs + __start (+ elem table) and close
  // transitively over the stdlib call graph. An eagerly-included helper that nothing
  // calls never enters this set — so allocator, memory, and exports reflect real use.
  // First, a loop that allocates nothing as emitted loses the compaction and the
  // release the census gave it (optimize/quiet-loops.js), and with them what they call.
  quietLoops(sec, { compactLoopLabels: ctx.plans.compactLoopLabels, includes: ctx.core.includes, imports: ctx.module.imports, stdlib: ctx.core.stdlib, keepsNothing: ctx.module.keepsNothing, callsNothing: ctx.module.callsNothing })
  let reachable = reachableStdlib(sec)
  const realize = (n) => { const v = ctx.core.stdlib[n]; try { return typeof v === 'function' ? v() : v } catch { return '' } }

  // Two distinct needs, kept separate:
  //  · needsAlloc — the program allocates at runtime: an allocator func is reachable,
  //    or shared-mem string literals seed a pool __start allocs. Drives the bump
  //    allocator (`__alloc`/`__alloc_hdr`/`__clear`), the `__heap` pointer, and the
  //    `_alloc`/`_clear` marshalling exports.
  //  · needsMemory — linear memory must merely *exist*: we allocate, OR a literal lives
  //    in a static data segment (a const pointer, no allocator behind it), OR a reached
  //    helper / inline body does a load/store, OR `__ptr_type` is reached (the module
  //    discriminates heap tags — an `instanceof`/`typeof x==='object'` whose argument the
  //    host marshals across the boundary). A data segment with no memory is invalid wasm,
  //    so memory can't be gated on allocation alone.
  // Explicit rewind (including an empty checkpoint) needs the arena's reset mark.
  const ALLOC_FUNCS = ['__alloc', '__alloc_hdr', '__alloc_hdr_n', '__clear']
  // Even an ignored catch can receive a long string or BigInt from the host.
  // Its boundary codec needs memory, without forcing Wasm allocator helpers.
  // The host's dynamic operations (the runtime's own imports: a property read of a host
  // object, a call of its method) hand the module any value, a long string or a host
  // reference among them, and take host objects as the module's arguments: the codec
  // that carries those is the one of a module with memory (interop.js bind), whatever
  // the module's own code reads. A module whose only heap work was building the
  // TypeError of a call of a non-function had its memory from that alone.
  const hostOps = ctx.transform.alloc !== false && [...reachable].some(n => /^\s*\(import /.test(realize(n)))
  ctx.runtime.hostThrows = ctx.runtime.userThrows && ctx.transform.alloc !== false &&
    (sec.imports.some(n => n[0] === 'import' && n[3]?.[0] === 'func') || hostOps)
  let needsAlloc = strPoolLen() > 0 || ALLOC_FUNCS.some(a => reachable.has(a)) ||
    // shared memory memory.init's the static region into __alloc'd space at start
    !!(ctx.memory.shared && dataLen() > 0)
  // What a loop that gives memory back keeps (emit/control-flow.js loopState), in a program that
  // allocates nothing: no heap, nothing to give back.
  if (!needsAlloc && reachable.has('__loop_close')) {
    const strip = (node) => { for (let i = node.length - 1; i > 0; i--) { const c = node[i]; if (!Array.isArray(c)) continue; if (c.loopState) node.splice(i, 1); else strip(c) } }
    for (const f of sec.funcs) strip(f)
    for (const name of [...ctx.core.includes]) if (name.startsWith('__loop_')) ctx.core.includes.delete(name)
    reachable = reachableStdlib(sec)
  }
  // No allocator, no heap and no mark to rewind to: gone before a helper
  // realized below reads either (reach.js `__survive`). Shared memory keeps its
  // heap pointer in memory and declares neither.
  if (!needsAlloc) { ctx.scope.globals.delete('__heap'); ctx.scope.globals.delete('__heap_reset') }
  // Memory ops can be emitted *inline* into user/start funcs (a heap-path char read
  // loads without calling a stdlib helper), so scan the emitted bodies too.
  const hasMemOp = (node) => some(node, n => typeof n[0] === 'string' && MEM_OPS.test(n[0]), { skipArrow: false })
  // `ctx.runtime.data` is never empty here — the number module seeds a static stringify
  // prefix (`NaNInfinity…`) at offset 0; stripStaticDataPrefix removes it when unused, so
  // the real question is whether any data lives *beyond* that strippable prefix.
  // An explicit `{ memory: pages }` / shared-memory option is a caller request to own
  // linear memory (e.g. to marshal host values in), independent of what the wasm itself
  // reaches — honour it even for an otherwise-memoryless program.
  const explicitMemory = ctx.memory.pages > 0 || !!ctx.memory.shared
  // A WASI host takes the module's memory export before it serves any call, one that
  // reads no memory too (`proc_exit`; wasmtime: "missing required memory export").
  const wasiImport = ctx.module.imports.some(i => i[1] === '"wasi_snapshot_preview1"')
  // An export that takes a value of any kind is handed arrays, objects and long strings by the
  // host, which writes them where the module could read them, one that only hands them on too.
  const takesValues = ctx.transform.alloc !== false && ctx.funcs.list.some(f => f._exportI64?.p.length > 0)
  const needsMemory = needsAlloc || explicitMemory || wasiImport || ctx.runtime.hostThrows || hostOps || takesValues ||
    dataLen() > (ctx.runtime.staticDataLen || 0) ||
    reachable.has('__ptr_type') ||
    [...reachable].some(n => MEM_OPS.test(realize(n))) ||
    sec.funcs.some(hasMemOp) || sec.start.some(hasMemOp)
  // Compaction of what the module keeps (module/core/compact.js): the host
  // calls it as the outermost call returns. Pulled where the frame census
  // (compile/analyze/frame-effects.js) found a site, or an emitted frame that
  // keeps or may keep what it allocates; link drops it where no export keeps
  // memory (optimize/arena-rewind.js). Where nothing can be kept the kernel
  // lays out no table, so the data segment's dead tail still goes.
  const mayKeep = () => {
    if (ctx.plans.hasSites || ctx.plans.closureUnsited?.size) return true
    const emitted = new Set(sec.funcs.filter(n => Array.isArray(n) && n[0] === 'func' && typeof n[1] === 'string').map(n => n[1].slice(1)))
    return ctx.funcs.list.some(f => !f.raw && emitted.has(f.name) && (f.frame == null || f.frame.unsited || f.frame.arenaUnsafe || f.frame.keeps || f.frame.flagged))
  }
  const pullCompact = () => needsAlloc && compactOn() && ctx.core.stdlib['__compact'] != null && mayKeep()
  // Emit only what's reachable: drop every eagerly-`inc`'d *internal* helper the program
  // never calls. This is what lets a const-array / static-string / atom module shed the
  // allocator, pointer dispatchers, and length helpers that an array/object module load
  // pulled in wholesale — and it keeps the dead allocator from dangling on the `$__heap`
  // we delete below. Scoped to `__`-prefixed names: module-namespace funcs (`math.sin`)
  // are pulled in on demand, never eagerly, so they're already minimal and never pruned
  // here (guarding against any reachability blind spot in a dotted-name template).
  for (const n of [...ctx.core.includes]) if (n.startsWith('__') && !reachable.has(n)) ctx.core.includes.delete(n)
  // The walk of what a frame's escapes wrote into (module/core/reach.js) is
  // called by the epilogue link gives the frame (optimize/arena-rewind.js),
  // which no call of the module names yet: where the log's writer is reached,
  // its reader comes with it, and link drops it with the frames that need none.
  // What a frame asks of a result that may be a heap value, in the epilogue
  // link gives it: there for a module that allocates, dropped by link where
  // no frame asks.
  if (needsAlloc && ctx.transform.optimize?.arenaRewind !== false && ctx.core.stdlib['__made'] != null) inc('__made')
  if (pullCompact()) { declarePin(); inc('__compact'); resolveIncludes() }
  // An export the host calls inside a call of its own, and that throws, leaves its loops open: the host has
  // them closed (interop.js `leave`), where the module calls the host at all.
  if (reachable.has('__loop_close') && (hostOps || sec.imports.some(n => n[0] === 'import' && n[3]?.[0] === 'func'))) { inc('__loop_left'); resolveIncludes() }
  // A loop that compacts what it keeps (optimize/loop-compact.js) calls the kernel's halves itself.
  if (needsAlloc && compactOn() && ctx.plans.compactLoopLabels?.size && ctx.core.stdlib['__gc_begin'] != null) {
    // whether a loop site walks from the escape log: its scope still stands where quiet-loops left the loop its compaction
    ctx.plans.logSites = [...ctx.plans.compactLoopLabels.values()].some(o => [...o.labels.values()].some(s => s.kind & LOOP.LOGS))
    declareSites(); inc('__gc_begin', '__gc_walk', '__gc_move', '__gc_mark', '__gc_cell', '__gc_fwd', '__gc_fwd_raw', '__mkptr', '__gc_stub', '__gc_end', '__loop_due', '__loop_paced', '__loop_later'); resolveIncludes()
    // the stub log's table, made as the module starts, below every mark (module/core/compact.js)
    let start = sec.start.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$__start')
    if (!start) sec.start.push(start = ['func', '$__start'], ['start', '$__start'])
    start.splice(findBodyStart(start), 0, ['global.set', '$__stubs', ['call', '$__alloc', ['i32.const', stubLogBytes()]]],
      ...(ctx.scope.globals.has('__durable_lo') ? [['global.set', '$__durable_lo', ['global.get', '$__heap']], ['global.set', '$__durable_skip', ['i32.const', stubLogBytes()]]] : []))
  }
  if (ctx.core.includes.has('__root')) {
    inc('__survive', '__root_reset', ...(ctx.plans.logSites ? ['__root_drop'] : [])); resolveIncludes()
    // Its log is made first thing as the module starts, below every mark a
    // frame takes; link takes the allocation back where no frame reads it.
    if (needsAlloc) {
      let start = sec.start.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$__start')
      if (!start) sec.start.push(start = ['func', '$__start'], ['start', '$__start'])
      start.splice(findBodyStart(start), 0, ['global.set', '$__roots', ['call', '$__alloc', ['i32.const', ROOT_LOG_BYTES]]])
    }
  }
  // Lazy data-table injection — schema Number-slot bits and numeric conversion
  // tables. Each table is appended only when
  // its owning function survived pruning, and its base global declared at the
  // offset. Must run HERE so dataPages (below) accounts for the addition; keeps
  // the tables out of programs that never convert decimals at runtime.
  //
  // Reachability here OVER-counts: a dead inlined helper's `arr[i] | 0` on an
  // untyped param pulls __to_num → __dec_to_f64, landing a table even when no
  // LIVE code uses it. Record each span (they are the data tail — the last
  // appends) so stripDeadLazyTables can excise dead ones post-lowering, once
  // reachability is exact. Base globals register in staticI32GlobalInits so a
  // later static-prefix strip shifts them like every other static offset.
  ctx.runtime.lazySpans = []
  // `fn` owns the table, or a list of functions that each read it: it lands when one is in,
  // and stays while any is live; `align`: its bytes' alignment (8 for the word tables)
  const injectTable = (fn, global, bytes, align = 8) => {
    const fns = Array.isArray(fn) ? fn : [fn]
    const owner = fns.find(f => ctx.core.includes.has(f))
    if (!owner || !bytes) return false
    const start = dataLen()
    dataAlign(align)
    // Shared memory: the table lands via memory.init at a runtime base, so the
    // global is MUTABLE and re-pointed at start (compile/index.js); its declared
    // init meanwhile holds the offset WITHIN the static region.
    const base = dataLen()
    declGlobal(global, 'i32', base, ctx.memory.shared ? undefined : { mut: false })
    if (ctx.memory.shared && !ctx.scope.globals.has('__staticBase')) declGlobal('__staticBase', 'i32')
    dataPush(bytes)
    ;(ctx.runtime.staticI32GlobalInits ??= []).push(global)
    ctx.runtime.lazySpans.push({ fn: '$' + owner, fns: fns.map(f => '$' + f), global, start, base, bytes, align })
    return true
  }
  // prevent double-injection on re-entry (null-sentinel; jz forbids delete)
  // The compaction's table (module/core/compact.js gcTableBytes): a lazy table
  // like the others, gone with the kernel where link drops it; the interned
  // spans before it stay reclaimable past it (static-data.js).
  if (ctx.core.includes.has('__gc_begin')) injectTable('__gc_begin', '__gc_tbl', gcTableBytes())
  if (ctx.core.includes.has('__bare')) injectTable('__bare', '__bare_tbl', bareTableBytes())
  if (injectTable('__schema_value', '__schema_number', ctx.runtime.schemaNumberTable)) ctx.runtime.schemaNumberTable = null
  if (injectTable('__dec_to_f64', '__el_tbl', ctx.runtime.elTable)) ctx.runtime.elTable = null
  if (injectTable('__ryu_pow5', '__ryu_tbl', ctx.runtime.ryuTable)) ctx.runtime.ryuTable = null
  // CR-pow log2/exp2 breakpoint tables (module/math.js's $math.pow_transcend) — both gated on
  // the SAME owning function since the shared kernel always needs both tables together.
  if (injectTable('math.pow_transcend', 'math.pow_log2_tbl', ctx.runtime.powLog2Table)) ctx.runtime.powLog2Table = null
  if (injectTable('math.pow_transcend', 'math.pow_exp2_tbl', ctx.runtime.powExp2Table)) ctx.runtime.powExp2Table = null
  // 2/π's bits for sin, cos and tan past 2^24 (module/math.js $math.rem_pio2, Payne–Hanek)
  if (injectTable('math.rem_pio2', 'math.pio2_tbl', ctx.runtime.pio2Table)) ctx.runtime.pio2Table = null
  // sin's and cos's kernel coefficients, interleaved (module/math.js quadrant; the two-lane
  // $math.sin2/cos2 reach them through their scalar fallback's pull)
  if (injectTable(['math.sin', 'math.cos', 'math.tan'], 'math.sincos_tbl', ctx.runtime.sincosTable)) ctx.runtime.sincosTable = null
  // The 2^(j/64) table both exponentials and pow reduce to (module/math/trig-tables.js
  // EXP2_TAB), and pow's log table: pow's default kernel (inline in $math.pow; crPow's has
  // tables of its own) and $math.pow_b read the first, $math.pow the second.
  const powKernel = !!ctx.runtime.powLogTable
  if (injectTable(powKernel ? ['math.exp2', 'math.exp', 'math.pow', 'math.pow_b'] : ['math.exp2', 'math.exp'], 'math.exp2_tbl', ctx.runtime.exp2Table)) ctx.runtime.exp2Table = null
  if (powKernel && injectTable('math.pow', 'math.pow_log_tbl', ctx.runtime.powLogTable)) ctx.runtime.powLogTable = null
  // The math kernels' constants (module/math.js kc): the words the kernels in the program
  // read, renumbered in the order they first name them, so a program carries its own
  // kernels' constants and no others (a late mirror, LATE_VEC_HELPERS, counts as in)
  if (ctx.runtime.mathKc) {
    const users = ctx.runtime.mathKcUsers.filter(f => ctx.core.includes.has(f) || LATE_VEC_HELPERS.has(f))
    const word = /offset=(\d+) \(global\.get \$math\.kc\)/g, at = new Map()
    for (const f of users) ctx.core.stdlib[f].replace(word, (m, k) => { if (!at.has(k)) at.set(k, at.size * 8); return m })
    const bytes = new Uint8Array(at.size * 8)
    for (const [k, to] of at) bytes.set(ctx.runtime.mathKc.subarray(+k, +k + 8), to)
    for (const f of users) ctx.core.stdlib[f] = ctx.core.stdlib[f].replace(word, (m, k) => `offset=${at.get(k)} (global.get $math.kc)`)
    if (at.size) injectTable(users, 'math.kc', bytes)
    ctx.runtime.mathKc = null
  }
  // The module's WASI words: sixteen bytes a WASI call answers into, or reads one iovec from, and
  // its caller reads at once (a clock's nanoseconds; a descriptor's buffer, length and count). A
  // table as the others are, so its global moves with the static data. Bytes a helper pushed for
  // itself, their address a constant of its text, did not: the strip of an unused static prefix
  // (static-data.js stripStaticDataPrefix) moves the data down and rewrites the addresses it knows
  // by their shape, a boxed pointer, a `__mkptr`, a store's; a call's argument and a load's stayed,
  // the prefix past their bytes, and the clock answered into the heap or the data after it.
  injectTable(['__time_ms', '__time_ns', '__fs_read_sync', '__fs_write_sync'], '__wasi_io', new Uint8Array(16))
  // each closure table slot's source arity (`fn.length`, module/function.js), the table whole by
  // now: bytes, after the word tables, so none of them pads past it
  injectTable('__closure_length', '__closure_len_tbl', ctx.closure.lengths && new Uint8Array(ctx.closure.lengths), 1)
  // a table injected above is static data the shared-memory start copies into __alloc'd
  // space too, where the program had none of its own (Math.exp alone)
  if (ctx.memory.shared && dataLen() > 0) needsAlloc = true
  if (needsMemory && ctx.module.modules.core) {
    if (needsAlloc) {
      for (const fn of ['__alloc', '__alloc_hdr', '__clear']) ctx.core.includes.add(fn)
      // Late-add of allocators may pull in transitive deps (__alloc → __memgrow,
      // etc.) that the initial resolveIncludes did not yet see; re-resolve.
      // No-op when the alloc trio was already present.
      resolveIncludes()
      // Record the post-init heap top into `__heap_reset` so `__clear` rewinds to
      // just above this module's init-time heap state (e.g. the self-compile compiler's
      // GLOBALS/atom tables), not into it. Done here — where `__heap` is known to
      // survive — as the last `__start` action before any non-returning timer loop.
      // No `__start` ⇒ no init allocations ⇒ `__heap_reset`'s data-end seed is right.
      // Module-global snapshot sweep: `__clear` rewinds the arena, so ANY mutable module
      // global still holding a pointer into it dangles — the whole warm-reuse landmine
      // class (a lazy `let CACHE = null` cache, json's `__jbuf` stringify buffer, watr's
      // in-kernel NCLS dict, a memoized string…). Fixing sites one at a time is
      // whack-a-mole (eager-NCLS peeled "Unknown memory end" only to expose the next
      // dangler behind it); the class fix is a CONTRACT: `_clear` restores every
      // runtime-written module global to its post-`__start` value — warm behaves as
      // fresh, minus the init cost. Blanket restore beats an is-ephemeral-pointer test:
      // it also heals SCALAR poisoning (a cached length/hash derived from round-1 arena
      // content is stale garbage even though it's no pointer). Mechanics: reserve one
      // durable slab slot per candidate (allocated at `__start` tail — BEFORE the
      // `__heap_reset` capture, so the slab sits under the watermark), store each
      // global's post-init value there, and re-load it in `__clear`. Only globals the
      // write-scan sees mutated OUTSIDE `__start` and its loops participate (read-only globals cannot
      // dangle, and rooting them here would defeat watr's dead-global pruning); with no
      // `__start` a global's post-init value IS its declared init — restore the constant
      // directly, no slot. Excluded: the runtime-protocol globals (each has its own
      // reset right here in `__clear` — resetting `__heap_reset` itself would be
      // self-defeating; the escape flag `__esc` and the mark `__base` every frame
      // and the host save and restore around a call; the count and the last entry of
      // the log of escapes, which its table, memory no reset touches, has to agree
      // with), `__tof_*` coercion scratch (written-before-read within one
      // expression, can never carry state across a round) and `__hc_*` helper counters
      // (diagnostics must observe rounds, not be reset by them). Symbol identities
      // also outlive arena rounds: resetting their counter could reissue a held value.
      const globalRestores = []
      if (!ctx.memory.shared && ctx.scope.globals.has('__heap_reset')) {
        const startFn = sec.start.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$__start')
        const SNAP_PROTOCOL = new Set(['__heap', '__heap_reset', '__heap_start', '__symbol_id',
          '__dyn_get_cache_off', '__dyn_get_cache_props', '__durable_fwd_buf', '__durable_fwd_n', '__durable_fwd_cap',
          '__durable_arr_seen', '__durable_arr_log', '__durable_tbl_last', '__durable_obj_last', '__gsnap_base', '__esc', '__base', '__esc_low', '__esc_held', '__lrec', '__rootn', '__root_hi', '__root_lost', '__root_held', '__rootl'])
        const runtimeWritten = new Set()
        const scanSet = (node) => {
          if (node[0] === 'global.set' && typeof node[1] === 'string' && node[1][0] === '$') runtimeWritten.add(node[1].slice(1))
        }
        for (const fn of sec.funcs) if (!isStartLoop(fn[1])) walkAst(fn, { enter: scanSet })
        // stdlib bodies are still WAT text here (parseWat runs later) — scan textually.
        // Helpers write registry globals too: collection's __seq, json's __jbuf/__jstack….
        // Thunked templates expand ONCE by contract (expansion-time ctx reads) — memoize
        // the expansion back into the registry so the later parseWat pass reuses this
        // exact string instead of expanding a second time.
        for (const name of ctx.core.includes) {
          let src = ctx.core.stdlib[name]
          if (typeof src === 'function') ctx.core.stdlib[name] = src = src()
          if (typeof src !== 'string') continue
          // the compaction's root function rewrites a global only where the program wrote it (module/core/compact.js)
          if (name === '__gc_roots') continue
          for (const m of src.matchAll(/\(global\.set \$([A-Za-z0-9_.$]+)/g)) runtimeWritten.add(m[1])
        }
        // Self-compile divergence diagnostics (see resolveIncludes' twin block).
        if (ctx.core.diagSink) ctx.core.diagSink.sweep = {
          includes: [...ctx.core.includes].sort().join(' '),
          runtimeWritten: [...runtimeWritten].sort().join(' '),
        }
        const SNAP_TYPES = { i32: 8, i64: 8, f32: 8, f64: 8, v128: 16 }
        const snapSlots = []   // [name, type, slabOffset]
        let slabBytes = 0
        // (the raw ABI has no `_clear`: only a phase checkpoint's reset reads a snapshot)
        if (ctx.transform.alloc !== false || reachable.has('__clear')) for (const name of runtimeWritten) {
          const g = ctx.scope.globals.get(name)
          if (!g || !g.mut || !SNAP_TYPES[g.type]) continue
          // `__enumc_*`: the for-in enum caches (module/object.js) – state the
          // reset below invalidates through the epoch, never restores.
          if (SNAP_PROTOCOL.has(name) || name.startsWith('__tof_') || name.startsWith('__hc_') || name.startsWith('__enumc_')) continue
          if (startFn) { snapSlots.push([name, g.type, slabBytes]); slabBytes += SNAP_TYPES[g.type] }
          // no __start ⇒ post-init value = declared init: restore the constant, no slot
          else globalRestores.push(`(global.set $${name} (${g.type}.const ${g.init ?? 0}))`)
        }
        if (ctx.core.diagSink?.sweep) {
          ctx.core.diagSink.sweep.snapSlots = snapSlots.map(([n]) => n).sort().join(' ')
          ctx.core.diagSink.sweep.restores = globalRestores.slice().sort().join(' ')
          ctx.core.diagSink.sweep.hasStart = !!startFn
        }
        if (startFn) {
          // Tier 2 payoff: when module init folded away entirely (static trees,
          // static schema table) and no global needs a snapshot slot, the ONLY
          // thing left to do is the __heap_reset capture — whose value is exactly
          // the seeded data-end init. Drop __start altogether.
          if (!snapSlots.length && findBodyStart(startFn) >= startFn.length) {
            const dirIdx = sec.start.findIndex(n => Array.isArray(n) && n[0] === 'start')
            sec.start.length = 0
            if (dirIdx !== -1) { /* directive lived in sec.start — cleared above */ }
          } else {
          const capture = ['global.set', '$__heap_reset', ['global.get', '$__heap']]
          const inject = [capture]
          if (snapSlots.length) {
            declGlobal('__gsnap_base', 'i32')
            inject.unshift(['global.set', '$__gsnap_base', ['call', '$__alloc', ['i32.const', String(slabBytes)]]],
              ...snapSlots.map(([name, type, off]) =>
                [`${type}.store`, `offset=${off}`, ['global.get', '$__gsnap_base'], ['global.get', `$${name}`]]))
            for (const [name, type, off] of snapSlots)
              globalRestores.push(`(global.set $${name} (${type}.load offset=${off} (global.get $__gsnap_base)))`)
          }
          startFn.push(...inject)
          // __heap_reset's DECLARED init is HEAP.START (the static-data-end address —
          // correct for the no-__start case, where it never gets overwritten and IS the
          // true rewind point). But every durable-vs-ephemeral guard (durableFwdLogIR/
          // durableLenLogIR and the saves — collection/durable.js) reads
          // $__heap_reset's CURRENT value, and while __start is STILL RUNNING (before the
          // `capture` instruction just injected above), that current value is still the
          // stale HEAP.START — which sits ABOVE the low reserved/static-data region a
          // compile-time-constant literal (array/object/collection built entirely from
          // literals) gets folded into. Any IN-PLACE header mutation of such a literal
          // reachable from module-level (non-function) init code — e.g. `let a = [1,2,3];
          // a.length = 2` at top level — then reads its own low static address as "off <
          // __heap_reset" and WRONGLY logs itself as a durable→this-round mutation to heal
          // away, even though it's establishing THIS module's own post-__start baseline,
          // not a runtime round's transient state. `_clear()` then "heals" it back to its
          // PRE-init-mutation content — corrupting the very state `_clear()` is supposed to
          // restore TO (native repro: `let a=[1,2,3,4,5,6,7,8]; a.length=5` then a BARE
          // `_clear()` with no other call reads the array back as all 8 original elements,
          // not the 5 the top-level truncate left it at). Fix: sentinel $__heap_reset to 0
          // (below every real, unsigned pointer — the reserved low region already treats
          // <8 as null/invalid, so 0 is never a live object's own address) as the FIRST
          // instruction of `__start`'s body, before any of its own init code runs. Every
          // guard above is `offset < $__heap_reset`-shaped (or `>=` for __is_eph_bits, same
          // polarity), so while __start executes, EVERY offset — static-low or freshly
          // heap-allocated — reads as "not durable yet", and none of the four helpers logs
          // anything (correct: __start has no prior round to protect against). The existing
          // end-of-body `capture` above restores the TRUE semantics — $__heap_reset becomes
          // the real post-init watermark — the instant __start finishes, unchanged for
          // every caller after that point.
          startFn.splice(findBodyStart(startFn), 0, ['global.set', '$__heap_reset', ['i32.const', 0]])
          }
        }
      }
      // __dyn_props reset: __clear rewinds the bump arena, but __dyn_props /
      // __dyn_get_cache_off / __dyn_get_cache_props (module/collection.js) cache
      // pointers/offsets INTO that arena across calls — a warm compile-clear-
      // compile loop (self-compile kernel: one instance, `_clear()` between compiles)
      // needs them reset too, or a later compile can read a dangling pointer or,
      // worse, alias a stale cached OFFSET onto a freshly-reused arena address
      // (an ABA hazard, not just a dangling one). Only patched in when __dyn_set
      // (the sole writer of __dyn_props) actually SURVIVED reachability pruning
      // (line ~616, just above) — those globals are declared unconditionally
      // whenever the collection module loads, so gating on mere declaration
      // (`ctx.scope.globals.has`) would inject a dead `global.set $__dyn_props`
      // into every such program, wasting bytes and leaking the __dyn_get_cache_*
      // names into WAT text that never otherwise mentions dynamic props (tripping
      // coarse `!/__dyn_get/.test(wat)`-style assertions — see test/closures.js).
      // Both blocks below extend the SAME `__clear` body — accumulate into one
      // shared list and rebuild once, so whichever runs second doesn't clobber the
      // other's addition (a program can need both: dyn-props AND durable-growth
      // relocation both reach here independent of each other).
      // The caches first: a phase's rewind (`__park_rewind_to`, module/core.js)
      // resets them too, and only them, since a phase's release lies above the
      // mark it keeps; the heals and the global restores below undo a round.
      const caches = [], resets = []
      if ((ctx.core.includes.has('__dyn_set') || ctx.core.includes.has('__dyn_set_own'))) {
        // The table and its membership filter return to what `__start` left
        // (the snapshot sweep above): a property a function was given at
        // init has no header to live in, so the table built there is its
        // home, below the watermark; a round saves it whole before its first
        // write, as any durable dictionary.
        if (ctx.scope.globals.has('__dyn_get_cache_off')) caches.push(`(global.set $__dyn_get_cache_off (i32.const ${DYN_CACHE_EMPTY}))`)
        if (ctx.scope.globals.has('__dyn_get_cache_props')) caches.push(`(global.set $__dyn_get_cache_props (f64.const 0))`)
        // A compaction moves the objects whose properties the table keeps by
        // their offset: the move rekeys it (module/core/compact.js `__gc_rekey_dyn`).
        if (ctx.core.includes.has('__gc_move')) {
          let move = ctx.core.stdlib['__gc_move']
          if (typeof move === 'function') move = move()
          ctx.core.stdlib['__gc_move'] = move.replace(';; rekey:dyn', '(call $__gc_rekey_dyn)')
          inc('__gc_rekey_dyn', '__gc_rehash', '__gc_box', '__gc_room', '__gc_fwd_raw', '__gc_was', '__map_hash')
        }
      }
      // for-in enum cache (core.js __hash_keys_ro / object.js ro-enumeration):
      // the cache keys a boxed array by table offset — both live in the arena
      // __clear rewinds, so a later round could re-issue the cached offset to a
      // NEW table and false-hit onto reclaimed memory (same ABA hazard as
      // __dyn_get_cache_off above). Gated on enumcConsumed, not reachability:
      // the OBJECT-arm fill sites are inline IR (no named helper to count).
      if (ctx.runtime.enumcConsumed)
        caches.push(`(global.set $__enumc_epoch (i32.add (global.get $__enumc_epoch) (i32.const 1)))`)
      // Durable relocation heal (collection.js's durableFwdLogIR / core.js's
      // __durable_fwd_log/__durable_fwd_heal): only reachable when some growable
      // ARRAY/HASH/SET/MAP relocation site actually logged a durable→ephemeral
      // forward this build — see durableFwdLogIR's header comment for the full
      // rationale. Must run before the next round can allocate over the logged
      // ephemeral targets, so it belongs in `__clear` alongside the arena rewind
      // (order vs the rewind itself doesn't matter — `_clear` never zeroes memory,
      // only moves the bump pointer — but keeping it grouped with the other resets
      // reads as "finish with this round's bookkeeping, then reclaim its arena").
      if (ctx.core.includes.has('__durable_fwd_log')) {
        // __durable_fwd_heal is called ONLY from this injected `__clear` text — it has
        // no OTHER call site for reachableStdlib (line ~582, already run) to have found
        // it through, so (unlike __durable_fwd_log itself, whose deps() edges at every
        // grow/shift call site make it self-compile-robust — see test/self-compile-includes.js)
        // it needs an explicit include here, mirroring the `__alloc`/`__alloc_hdr`/
        // `__clear` late-add just above. `inc()`, not a raw `ctx.core.includes.add()`:
        // the former is what test/self-compile-includes.js's source-scan recognizes as an
        // explicit (self-compile-safe) edge. No further resolveIncludes() needed:
        // __durable_fwd_heal's body calls nothing else (raw i32 loads/stores + global
        // get/set only).
        inc('__durable_fwd_heal')
        resets.push(`(call $__durable_fwd_heal)`)
      }
      // Durable ARRAY, TABLE and FIELD heal (module/collection/durable.js's
      // durableArrSnapIR/durableArrSnapNode/durableTblSnapIR, core/durable-log.js's
      // records and __durable_arr_heal), last: a record holds its words as the
      // round found them, so it wins over a header the relocation heal restored.
      // Same explicit-include reasoning as __durable_fwd_heal above.
      if (ctx.core.includes.has('__durable_arr_snap') || ctx.core.includes.has('__durable_obj_snap') || ctx.core.includes.has('__durable_words_snap')) {
        inc('__durable_arr_heal')
        // an object's heal asks each saved value whether it names memory of the round
        if (ctx.core.includes.has('__durable_obj_snap')) inc('__is_eph_bits')
        resets.push(`(call $__durable_arr_heal)`)
      }
      // Global-snapshot restores (see the sweep above) join the same rebuilt body.
      // Order is free — restores touch only globals + the durable slab, which the
      // rewind never moves — but bookkeeping-then-rewind-then-restore reads naturally.
      if (caches.length || resets.length || globalRestores.length) {
        const clear = ctx.core.stdlib['__clear']
        // Preserve the allocator's rewind operation: shared heaps keep their
        // pointer in linear memory and have neither owned-heap global.
        ctx.core.stdlib['__clear'] = clear.slice(0, clear.lastIndexOf(')')) +
          '\n' + [...caches, ...resets, ...globalRestores].join('\n') + ')'
      }
      if (caches.length && ctx.core.includes.has('__park_rewind_to')) {
        const rewind = ctx.core.stdlib['__park_rewind_to'], at = rewind.lastIndexOf('(f64.const')
        ctx.core.stdlib['__park_rewind_to'] = rewind.slice(0, at) + caches.join('\n') + '\n      ' + rewind.slice(at)
      }
    }
    // Initial pages must cover the static data segment (it loads at instantiation), not
    // just the default 1 — otherwise a module whose constants exceed 64 KiB emits a data
    // segment that overflows its own memory. The heap grows past this on demand via
    // __memgrow. (Shared memory loads literals via memory.init into allocated space, so
    // its initial size isn't pinned by the data length.)
    const dataPages = ctx.memory.shared ? 0 : Math.ceil((dataLen() + (ctx.core.includes.has('__loop_open') ? 2 * LOOP_RECORD.OUTER : 0)) / 65536)
    const pages = Math.max(ctx.memory.pages || 1, dataPages)
    const max = ctx.memory.max || 0   // 0 = no maximum (unbounded growth)
    if (max && pages > max) err(`Static data needs ${pages} initial pages, exceeding memory.maximum (${max})`)
    // The forwarding chase's bound (layout.js followForwardingWat) holds the memory's size
    // from instantiation, as __memgrow keeps it after: seeded 0, it followed no forward
    // before the module's first allocation grew the memory, and an array of the static data
    // a shift had forwarded read its forward as its header (two shifts at the top level
    // read the length as an address; a queue drained there never ended).
    const end64 = ctx.scope.globals.get('__heap_end64')
    if (end64) end64.init = pages * 65536
    // Truly-shared memory (opts.sharedMemory) declares the `shared` memtype —
    // the spec requires an explicit max there (default: the wasm32 page ceiling).
    // Plain imported memory (opts.importMemory / a Memory-valued opts.memory)
    // stays non-shared, or a host passing an ordinary Memory could never link.
    if (ctx.memory.shared) sec.imports.push(['import', '"env"', '"memory"',
      ctx.memory.atomic ? ['memory', pages, max || 65536, 'shared']
        : max ? ['memory', pages, max] : ['memory', pages]])
    else sec.memory.push(max ? ['memory', ['export', '"memory"'], pages, max] : ['memory', ['export', '"memory"'], pages])
    if (needsAlloc && ctx.transform.alloc !== false && ctx.core._allocRawFuncs)
      sec.funcs.push(...ctx.core._allocRawFuncs.map(parseTemplate))
  }

  const stdlibStr = (name) => {
    const v = ctx.core.stdlib[name]
    return typeof v === 'function' ? v() : v
  }
  ctx.core.extImports ??= new Set()
  for (const name of Object.keys(ctx.core.stdlib)) {
    if (name.startsWith('__ext_') && ctx.core.includes.has(name)) {
      const parsed = parseTemplate(stdlibStr(name))
      sec.extStdlib.push(parsed[0] === "module" ? parsed[1] : parsed)
      ctx.core.extImports.add(name)
      ctx.core.includes.delete(name)
    }
  }
  for (const n of ctx.core.includes) if (!ctx.core.stdlib[n]) err(`internal: stdlib '${n}' was requested but never registered (this is a jz bug — feature pulled in something it can't deliver)`)
  // (compile/emit/apart.js: the reads of a function it printed, marked again)
  const reads = ctx.funcs.apartReads, marked = (name, fn) => {
    let calls = 0
    if (reads && name.startsWith('__apart')) walkAst(fn, { enter: (n) => { if (n[0] === 'call') { const prop = reads.get(`${name} ${calls++}`); if (prop !== undefined) { n.dvProp = prop; n.dvObject = false } } } })
    return fn
  }
  sec.stdlib.push(...[...ctx.core.includes].map(n => instrumentHelperCounter(n, marked(n, parseTemplate(stdlibStr(n))))))
}

export function syncImports(sec) {
  for (const imp of ctx.module.imports) {
    if (!sec.imports.some(i => i[1] === imp[1] && i[2] === imp[2])) sec.imports.push(imp)
  }
}
