/**
 * The compaction's leaf: whether a module compacts, whether its loops
 * compact in place, and the stub log the growth helpers feed those loops
 * (module/array.js relocateWat, module/collection/upsert.js). A leaf so the
 * collections can import it: module/core/compact.js imports the collections.
 *
 * @module core/stub-log
 */
import { ctx, declGlobal } from '../../src/ctx.js'

/** Whether the module compacts what it keeps: an owned memory on either host, the rewind on, no fixed-memory
 *  contract, and the option not off. A loop compacts in place wherever its module runs; the compaction as an
 *  outermost call returns runs where a host asks for it (`__jz_compact`: interop.js does, a WASI runtime does
 *  not), and comes with the loops' all the same: a reset heals what a loop's compaction moved by the same kernel
 *  (a loop's alone, in a module without it, read a dictionary grown at start wrong after a reset, and hung). */
export const compactOn = () => ctx.transform.host !== 'native' && !ctx.memory.shared && !ctx.memory.atomic && ctx.transform.optimize?.compact !== false
  && ctx.transform.optimize?.arenaRewind !== false && !ctx.memory.fixed?.length

/** Whether loops compact in place (optimize/loop-compact.js): the growth
 *  helpers then log the stubs a compaction must rewrite (`stubLogIR`). */
export const sitesOn = () => compactOn() && !!ctx.plans.compactLoopLabels?.size
/** The stub log: a block that grew left a stub forwarding to its new block,
 *  which a caller's local may still name across a loop's compaction;
 *  entries of [stub address, box of the new block], 16 bytes each.
 *  `optimize.compactStubs` sets how many: 65,536 (1 MB of address space, a
 *  page of it resident per 4,096 entries written) holds a parser's run (5
 *  thousand) or an assembler's (14 thousand) several times over; a
 *  compiler's phases take a million. */
export const stubEntries = () => {
  const asked = ctx.transform.optimize?.compactStubs ?? 65536
  // a declared maximum bounds the table to a sixteenth of the memory
  const max = ctx.memory.max > 0 ? ctx.memory.max * 65536 : 0
  return max ? Math.max(16, Math.min(asked, max >> 8)) : asked
}
export const stubLogBytes = () => stubEntries() * 16
/** The globals of a module whose loops compact: the stub log's table, its
 *  count, and the lowest address of a stub the full log could not take (all
 *  ones while it took every one): a compaction whose floor lies above it
 *  declines, one at or below it runs, every stub it lost lying above its
 *  floor, and the log is whole again after its move. */
/** The host's pin, declared with the kernels (wat/assemble/stdlib-pull.js): the
 *  end of the highest block the host holds by address (a view of the module's
 *  memory, a closure, storage it made). No compaction moves memory below it;
 *  the host raises it as it decodes (interop.js). */
/** A walk's cost saturates here (a gibibyte): twice it still fits an i32, and
 *  past it the pressure rule, not the amortizing one, times compactions. */
export const COST_CAP = 1 << 30
/** A loop site's slack past twice the walked cost (times the walk's yield, 1…8: module/core/compact.js `__gc_thresh`), and the margin it keeps
 *  from the memory's cap for the kernel's scratch (optimize/loop-compact.js).
 *  Two megabytes keep a loop's churn within the cache: a parse loop's fresh
 *  objects at sixteen ran 1.6× its time (json on x64), the walks it saves
 *  costing less than the cold memory it touched. */
export const SLACK = 2 << 20, MARGIN = 64 << 20
/** The pressure rule's slack past an eighth of the walk: near the cap a walk
 *  still comes once per sixteen megabytes at most, not per two, so a large
 *  live set is not walked several times for each megabyte it frees. */
export const PRESSURE_SLACK = 16 << 20
/** JZ_DEBUG_COMPACT=1, read as the compiler loads: every chance to compact
 *  takes it. The slack is a word, a loop's next walk waits for nothing past
 *  the heap its move left (`__gc_thresh`), and the host walks at every
 *  outermost return (interop.js `settle`): a pointer a compaction left stale
 *  shows where, compacting rarely, it would hide. */
export const DBG_COMPACT = typeof process !== 'undefined' && process.env?.JZ_DEBUG_COMPACT === '1'
/** The slack a build asks for (`optimize.compactSlack`, bytes), SLACK unless set. */
export const compactSlack = () => DBG_COMPACT ? 8 : ctx.transform.optimize?.compactSlack ?? SLACK
export const declarePin = () => {
  if (ctx.scope.globals.has('__pin')) return
  declGlobal('__pin', 'i32', 0, { export: '__jz_pin' })
  // what the last compaction walked, in bytes of the blocks it reached in the
  // heap, above the floor and below: what the next one costs, which its trigger amortizes
  // (the host's `settle`, interop.js; a loop's site, optimize/loop-compact.js)
  declGlobal('__g_cost', 'i32', 0, { export: '__jz_g_cost' })
  // set by the host once it holds a view of the module's memory (interop.js),
  // which a grow detaches: a walk then lays its scratch out in the memory as
  // it stands, or declines
  declGlobal('__viewed', 'i32', 0, { export: '__jz_viewed' })
}
export const declareSites = () => {
  declarePin()
  if (ctx.scope.globals.has('__stubn')) return
  const dbg = typeof process !== 'undefined' && process.env?.JZ_DEBUG_GC === '1'
  for (const g of ['__stubs', '__stubn']) declGlobal(g, 'i32', 0, dbg ? { export: g } : undefined)
  declGlobal('__stub_lost', 'i32', -1, dbg ? { export: '__stub_lost' } : undefined)
  // whether the walk under way is a loop site's, which leaves the escape log naming no memory it moves (module/core/compact.js
  // `__gc_begin`), where a site walks from the log
  if (ctx.plans.logSites) declGlobal('__g_logged', 'i32', 0)
}
/** A growth helper's log of the stub it leaves at `off`, forwarding to `newOff`. */
export const stubLogIR = (off, newOff, tag) => sitesOn()
  ? `(call $__gc_stub (local.get $${off}) (i64.reinterpret_f64 (call $__mkptr (i32.const ${tag}) (i32.const 0) (local.get $${newOff}))))` : ''
