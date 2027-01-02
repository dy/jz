/**
 * Release by reach: what a call that ran an escape keeps of its memory.
 *
 * A frame that ran no escape restores the heap to its mark (optimize/
 * arena-rewind.js). One that did kept all it allocated, a megabyte of
 * temporaries beside the one array it filed in a cache. Here it keeps what
 * the escapes made reachable, and no more than lies below it: the heap goes
 * back to the end of the highest block a value it stored can reach.
 *
 * An escape that writes into storage older than every frame reading the flag
 * (`$__base`) logs where it wrote: the receiver (`__esc_val`, `__esc_elem`),
 * the cell of a captured binding (`__esc_cell`), the value a module binding
 * took (`__esc_root`). Whatever a frame made can be reached from outside it
 * only through such storage, and only by a store that ran while the frame
 * did, so the log names every way in. `__survive` walks from it when the
 * outermost frame returns, through the blocks the frame made, as they stand
 * then: a store of one fresh value into another needs no log.
 *
 * Nothing moves, and the walk takes every word that reads as a pointer into
 * the frame's memory for one: a number that happens to read so keeps a block
 * more, never one less. Blocks below the highest reached stay where they
 * are, reached or not.
 *
 * The frame keeps all it allocated, as before, where an escape named no
 * address and logged nothing (the flag at zero: a host handed a value, a
 * catch, a table of the runtime's own, optimize/arena-rewind.js), where the
 * log is full, or where the walk finds no room for its own stack.
 *
 * @module core/reach
 */
import { numericArraysOn } from '../../src/compile/numeric-arrays.js'
import { buildsOn } from '../../src/compile/string-builder.js'
import { ctx, PTR, LAYOUT, HEAP, FORWARDING_MASK } from '../../src/ctx.js'
import { nanPrefixHex, nanPrefixMaskHex, ssoBitI64Hex, STR_CAP_BIT, ARRAY_RAW, DUE, LOOP, LOOP_RECORD, RELEASE_BYTES, byteRoomWat } from '../../layout.js'
import { wideBig } from '../../src/ir.js'
import { collectionLaneBytes } from '../collection/upsert.js'
import { ordStrideWat } from '../collection/ordered.js'
import { recordsOn } from '../../src/compile/array-records.js'
import { bareOn, bareDeps } from './bare.js'

// JZ_DEBUG_POISON=1: what the walk frees is overwritten, as a frame's restore does.
const DBG_POISON = typeof process !== 'undefined' && process.env?.JZ_DEBUG_POISON === '1'

/** Whether a frame that ran an escape walks from what it wrote into: the
 *  pass is on, and so is the rewind it refines. */
export const reachOn = () => ctx.transform.optimize?.arenaReach === true && ctx.transform.optimize.arenaRewind !== false

/** Whether a receiver at `a` is older than every frame reading the flag
 *  (below `$__base`), or older than what an open loop may give back (below
 *  `$__ibase`, emit/control-flow.js loopState):
 *  a way in the log must name. */
export const belowLog = (a) => ctx.scope.globals.has('__ibase')
  ? `(i32.or (i32.lt_u ${a} (global.get $__base)) (i32.lt_u ${a} (global.get $__ibase)))`
  : `(i32.lt_u ${a} (global.get $__base))`

/** Receivers the log holds: past them the frame keeps all. Its slots are
 *  twice as many, a table an entry is found in by its address. */
const ROOTS = 128, SLOTS = 2 * ROOTS
/** The log's bytes, allocated as the module starts (wat/assemble/stdlib-pull.js):
 *  below every mark a frame takes, no call pays for it or holds it. */
export const ROOT_LOG_BYTES = SLOTS * 8
/** The tags whose pointer names memory of the module's. */
const HEAP_TAGS = 0x7FF & ~((1 << PTR.ATOM) | (1 << PTR.EXTERNAL))
const SET_ENTRY = 16, MAP_ENTRY = 24

export const registerReach = () => {
  const heap = ctx.memory.shared ? `(i32.load (i32.const ${HEAP.PTR_ADDR}))` : '(global.get $__heap)'
  const tagOf = (b) => `(i32.wrap_i64 (i64.and (i64.shr_u ${b} (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))`
  const auxOf = (b) => `(i32.wrap_i64 (i64.and (i64.shr_u ${b} (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))`
  const isBox = (b) => `(i64.eq (i64.and ${b} (i64.const ${nanPrefixMaskHex()})) (i64.const ${nanPrefixHex()}))`

  // The log of one outermost frame (globals of src/compile/index.js):
  // `__roots` its table, made as the module starts, `__rootn` its count,
  // all ones once it is full, or where there is no table to fill, `__rootl`
  // the entry asked for last (module/core.js asks it first). An entry
  // stands at the slot its address names or at the next one free, so a store
  // into a receiver the log holds finds it at once, however many it holds;
  // no entry is zero, and half the slots stay empty.
  //
  // Where a loop site walks from the log (`ctx.plans.logSites`), a receiver the log cannot take
  // lowers `$__root_lost`: a site whose floor lies at or below the lowest such receiver walks from
  // the log all the same (module/core/compact.js `__gc_begin`), as one at or below the stub log's
  // `__stub_lost` does. It is not kept as the last entry: a store into it asks again, in whatever
  // scope it runs, and one above the log's highest entry is lost at once. A full log is read by no frame, which keeps all (`__survive`), and a site needs of it the
  // receivers below its floor alone: so it takes a receiver where it holds fewer than its count
  // (`$__root_held`, which the gives that prune it lower), and else keeps the lowest it can, a
  // receiver below its highest entry taking that entry's place, the entry lost. A compaction whose
  // floor lies at or below every receiver lost walks (an outer loop, whose floor is the lower), one
  // whose floor lies above any declines; the receivers a store made a way into are older than the
  // values stored, and the oldest are the ways into the most loops.
  const SLOT = (b) => `(i32.shl (i32.shr_u (i32.mul (i32.wrap_i64 (i64.shr_u ${b} (i64.const 3))) (i32.const 0x9E3779B1)) (i32.const ${32 - Math.log2(SLOTS)})) (i32.const 3))`
  const STEP = `(local.set $p (i32.add (local.get $p) (i32.const 8)))
      (if (i32.eq (local.get $p) (i32.add (local.get $lo) (i32.const ${ROOT_LOG_BYTES}))) (then (local.set $p (local.get $lo))))`
  ctx.core.stdlib['__root'] = () => !ctx.plans.logSites ? `(func $__root (param $b i64)
    (local $n i32) (local $p i32) (local $lo i32) (local $w i64)
    (global.set $__rootl (local.get $b))
    (local.set $n (global.get $__rootn))
    (if (i32.lt_s (local.get $n) (i32.const 0)) (then (return)))
    (if (i32.eqz (local.tee $lo (global.get $__roots))) (then (global.set $__rootn (i32.const -1)) (return)))
    (local.set $p (i32.add (local.get $lo) ${SLOT('(local.get $b)')}))
    (loop $probe
      (if (i64.eq (local.tee $w (i64.load (local.get $p))) (local.get $b)) (then (return)))
      (if (i64.eqz (local.get $w))
        (then
          (if (i32.ge_u (local.get $n) (i32.const ${ROOTS})) (then (global.set $__rootn (i32.const -1)) (return)))
          (i64.store (local.get $p) (local.get $b))
          (global.set $__rootn (i32.add (local.get $n) (i32.const 1)))
          (return)))
      ${STEP}
      (br $probe)))` : `(func $__root (param $b i64)
    (local $n i32) (local $p i32) (local $lo i32) (local $w i64) (local $k i32) (local $hi i32) (local $m i32) (local $q i32) (local $s i32)
    (global.set $__rootl (local.get $b))
    (local.set $n (global.get $__rootn))
    (block $lost
      (block $laid
        (if (i32.eqz (local.tee $lo (global.get $__roots))) (then (global.set $__rootn (i32.const -1)) (br $lost)))
        (local.set $p (i32.add (local.get $lo) ${SLOT('(local.get $b)')}))
        (if (i32.lt_s (local.get $n) (i32.const 0))
          (then
            ;; full: at its count, none above its highest entry; where it stands, or the free slot its probe
            ;; ends at while the log holds fewer than its count
            (if (i32.ge_u (global.get $__root_held) (i32.const ${ROOTS}))
              (then (br_if $lost (i32.gt_u (i32.wrap_i64 (local.get $b)) (global.get $__root_hi)))))
            (local.set $s (local.get $p))
            (block $end (loop $scan
              (if (i64.eq (local.tee $w (i64.load (local.get $p))) (local.get $b)) (then (return)))
              (br_if $end (i64.eqz (local.get $w)))
              ${STEP}
              (br $scan)))
            (if (i32.ge_u (global.get $__root_held) (i32.const ${ROOTS}))
              (then
                ;; else in place of the highest entry, where it lies above this one
                (br_if $lost (i32.ge_u (i32.wrap_i64 (local.get $b)) (global.get $__root_hi)))
                (local.set $k (global.get $__roots))
                (local.set $hi (i32.const 0))
                (local.set $m (i32.const 0))
                (block $top (loop $each
                  (br_if $top (i32.ge_u (local.get $k) (i32.add (global.get $__roots) (i32.const ${ROOT_LOG_BYTES}))))
                  (if (i64.ne (local.tee $w (i64.load (local.get $k))) (i64.const 0))
                    (then (if (i32.ge_u (i32.wrap_i64 (local.get $w)) (local.get $hi))
                      (then (local.set $m (local.get $hi)) (local.set $hi (i32.wrap_i64 (local.get $w))) (local.set $q (local.get $k)))
                      (else (if (i32.gt_u (i32.wrap_i64 (local.get $w)) (local.get $m)) (then (local.set $m (i32.wrap_i64 (local.get $w)))))))))
                  (local.set $k (i32.add (local.get $k) (i32.const 8)))
                  (br $each)))
                ;; (the bound a give left loose, made exact)
                (global.set $__root_hi (local.get $hi))
                (br_if $lost (i32.ge_u (i32.wrap_i64 (local.get $b)) (local.get $hi)))
                (if (i32.lt_u (local.get $hi) (global.get $__root_lost)) (then (global.set $__root_lost (local.get $hi))))
                (global.set $__root_hi (select (local.get $m) (i32.wrap_i64 (local.get $b)) (i32.gt_u (local.get $m) (i32.wrap_i64 (local.get $b)))))
                ;; its slot the evicted one's where that lies on its probe before the free slot, which a hole there would end
                (i64.store (local.get $q) (i64.const 0))
                (if (i32.lt_u (i32.and (i32.sub (local.get $q) (local.get $s)) (i32.const ${ROOT_LOG_BYTES - 1}))
                              (i32.and (i32.sub (local.get $p) (local.get $s)) (i32.const ${ROOT_LOG_BYTES - 1})))
                  (then (local.set $p (local.get $q)))))
              (else (global.set $__root_held (i32.add (global.get $__root_held) (i32.const 1)))))
            (i64.store (local.get $p) (local.get $b))
            (br $laid)))
        (loop $probe
          (if (i64.eq (local.tee $w (i64.load (local.get $p))) (local.get $b)) (then (return)))
          (if (i64.eqz (local.get $w))
            (then
              (if (i32.ge_u (local.get $n) (i32.const ${ROOTS})) (then (global.set $__rootn (i32.const -1)) (br $lost)))
              (i64.store (local.get $p) (local.get $b))
              (global.set $__rootn (i32.add (local.get $n) (i32.const 1)))
              (br $laid)))
          ${STEP}
          (br $probe)))
      ;; the highest address the log names, once an entry is laid (\`__root_drop\`)
      (if (i32.gt_u (i32.wrap_i64 (local.get $b)) (global.get $__root_hi)) (then (global.set $__root_hi (i32.wrap_i64 (local.get $b)))))
      (return))
    ;; the receiver not taken, the lowest since the innermost loop opened (\`__loop_open\`); the count
    ;; the log held as it went full
    (if (i32.lt_u (i32.wrap_i64 (local.get $b)) (global.get $__root_lost)) (then (global.set $__root_lost (i32.wrap_i64 (local.get $b)))))
    (if (i32.ge_s (local.get $n) (i32.const 0)) (then (global.set $__root_held (local.get $n))))
    (global.set $__rootl (i64.const 0)))`

  // The log starts empty with the outermost frame: emptied where the frame
  // before it wrote one, so a call that logs nothing pays a test.
  ctx.core.stdlib['__root_reset'] = () => `(func $__root_reset
    (if (global.get $__rootn)
      (then
        (if (global.get $__roots) (then (memory.fill (global.get $__roots) (i32.const 0) (i32.const ${ROOT_LOG_BYTES}))))
        (global.set $__rootl (i64.const 0))
        ${ctx.plans.logSites ? '(global.set $__root_hi (i32.const 0)) (global.set $__root_lost (i32.const -1))' : ''}
        (global.set $__rootn (i32.const 0)))))`

  // Memory from `top` on given back (a frame's release, a loop's release of its iterations): the
  // entries naming it go, so the log names only memory that stands (`$__root_hi` the highest
  // address it names, which spares the scan where none lies there). A compacting loop walks from
  // the log precisely (module/core/compact.js `__gc_begin`): an entry a frame inside an earlier
  // scope logged, the frame then giving its receiver back, named whatever the heap put there next.
  // A slot emptied ends a probe early: the receiver past it may be logged again, which costs a slot.
  // Where no loop site walks from the log, no walk reads it precisely: nothing prunes it. A full log
  // is pruned too, its count kept full: a site walks from what it holds (\`$__root_lost\`), and a
  // lost receiver given back is no way in any more.
  ctx.core.stdlib['__root_drop'] = `(func $__root_drop (param $top i32)
    (local $p i32) (local $e i32) (local $a i32) (local $hi i32)
    (if (i32.ge_u (global.get $__root_lost) (local.get $top)) (then (global.set $__root_lost (i32.const -1))))
    (if (i32.lt_u (global.get $__root_hi) (local.get $top)) (then (return)))
    (if (i32.eqz (global.get $__rootn)) (then (return)))
    (local.set $p (global.get $__roots))
    (local.set $e (i32.add (local.get $p) (i32.const ${ROOT_LOG_BYTES})))
    (block $done (loop $slot
      (br_if $done (i32.ge_u (local.get $p) (local.get $e)))
      (if (i64.ne (i64.load (local.get $p)) (i64.const 0))
        (then
          (local.set $a (i32.wrap_i64 (i64.load (local.get $p))))
          (if (i32.ge_u (local.get $a) (local.get $top))
            (then
              (i64.store (local.get $p) (i64.const 0))
              (if (i32.gt_s (global.get $__rootn) (i32.const 0)) (then (global.set $__rootn (i32.sub (global.get $__rootn) (i32.const 1))))
                (else (global.set $__root_held (i32.sub (global.get $__root_held) (i32.const 1))))))
            (else (if (i32.gt_u (local.get $a) (local.get $hi)) (then (local.set $hi (local.get $a))))))))
      (local.set $p (i32.add (local.get $p) (i32.const 8)))
      (br $slot)))
    (global.set $__root_hi (local.get $hi))
    (if (i32.ge_u (i32.wrap_i64 (global.get $__rootl)) (local.get $top)) (then (global.set $__rootl (i64.const 0)))))`

  // The cell of a captured binding took a value: the flag goes down to the
  // cell, and a cell older than every reading frame is a way in.
  ctx.core.stdlib['__esc_cell'] = () => `(func $__esc_cell (param $a i32)
    (call $__esc_at (local.get $a))
    (if ${belowLog('(local.get $a)')}
      (then (if (i32.ne (global.get $__base) (i32.const -1)) (then (call $__root (i64.extend_i32_u (local.get $a))))))))`

  // A module binding took the value: one a running call made is a way in by
  // itself, and the flag goes to one, below every mark and above the zero of
  // an escape the log does not describe. A value made before every reading
  // frame, a number, an atom, a host's value, a string held in its pointer
  // escape nothing.
  ctx.core.stdlib['__esc_root'] = `(func $__esc_root (param $v f64)
    (local $b i64) (local $t i32)
    (if (f64.eq (local.get $v) (local.get $v)) (then (return)))
    (local.set $b (i64.reinterpret_f64 (local.get $v)))
    (local.set $t ${tagOf('(local.get $b)')})
    (if (i32.eqz (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${HEAP_TAGS}))) (then (return)))
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
          (i64.ne (i64.and (local.get $b) (i64.const ${ssoBitI64Hex()})) (i64.const 0)))
      (then (return)))
    (if (i32.lt_u (i32.wrap_i64 (local.get $b)) (global.get $__base)) (then (return)))
    (call $__root (local.get $b))
    (if (i32.lt_u (i32.const 1) (global.get $__esc)) (then (global.set $__esc (i32.const 1)))))`

  // Memory up to `need` for the walk's own stack: no allocation, the heap's
  // top stays. Zero where the memory cannot grow: the frame then keeps all.
  ctx.core.stdlib['__reach_room'] = `(func $__reach_room (param $need i32) (result i32)
    (local $have i64) (local $pages i32)
    (local.set $have (i64.shl (i64.extend_i32_u (memory.size)) (i64.const 16)))
    (if (i64.gt_u (i64.extend_i32_u (local.get $need)) (local.get $have))
      (then
        (local.set $pages (i32.add (i32.wrap_i64 (i64.shr_u (i64.sub (i64.add (i64.extend_i32_u (local.get $need)) (i64.const 65535)) (local.get $have)) (i64.const 16))) (i32.const 1)))
        (if (i32.eq (memory.grow (local.get $pages)) (i32.const -1)) (then (return (i32.const 0))))
        (local.set $have (i64.shl (i64.extend_i32_u (memory.size)) (i64.const 16)))
        (global.set $__heap_end (select (i32.const -1) (i32.wrap_i64 (local.get $have)) (i64.ge_u (local.get $have) (i64.const 0x0000000100000000))))
        (global.set $__heap_end64 (local.get $have))))
    (global.set $__r_lim (select (i32.const -8) (i32.wrap_i64 (local.get $have)) (i64.gt_u (local.get $have) (i64.const 0xFFFFFFF8))))
    (i32.const 1))`

  // A word that reads as a pointer into the frame's memory waits on the stack,
  // the first that names its block alone: a block a thousand words name is walked
  // once and waits once (the jobs kernel of bench/_loops/frames.mjs, one job in
  // every slot of an array: 46 of its 98 operators an element were the walk's).
  // An array's record (module/collection/record.js) is a block of the heap's too.
  ctx.core.stdlib['__reach_see'] = () => `(func $__reach_see (param $w i64)
    (local $t i32) (local $off i32) (local $sp i32)
    (if (i32.eqz ${isBox('(local.get $w)')}) (then (return)))
    (local.set $t ${tagOf('(local.get $w)')})
    (if (i32.eqz (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${HEAP_TAGS | (recordsOn() ? 1 << PTR.RECORD : 0)}))) (then (return)))
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
          (i64.ne (i64.and (local.get $w) (i64.const ${ssoBitI64Hex()})) (i64.const 0)))
      (then (return)))
    (local.set $off (i32.wrap_i64 (local.get $w)))
    (if (i32.or (i32.lt_u (local.get $off) (global.get $__r_mark)) (i32.ge_u (local.get $off) (global.get $__r_top))) (then (return)))
    ;; and once: a block met before, walked or waiting, does not wait again
    (if (i32.eqz (call $__reach_new (local.get $off))) (then (return)))
    (local.set $sp (global.get $__r_sp))
    (if (i32.eqz (local.get $sp)) (then (return)))
    (if (i32.gt_u (i32.add (local.get $sp) (i32.const 8)) (global.get $__r_lim))
      (then (if (i32.eqz (call $__reach_room (i32.add (local.get $sp) (i32.const 65536))))
        (then (global.set $__r_sp (i32.const 0)) (return)))))
    (i64.store (local.get $sp) (local.get $w))
    (global.set $__r_sp (i32.add (local.get $sp) (i32.const 8))))`

  // The words of a block, each taken for a value, or, its high word zero, for
  // the address of a cell a captured binding lives in (a closure's
  // environment holds such, module/function.js): the cell stays, and the
  // value in it waits.
  ctx.core.stdlib['__reach_cells'] = `(func $__reach_cells (param $p i32) (param $n i32)
    (local $e i32) (local $w i64) (local $c i32)
    (local.set $e (i32.add (local.get $p) (i32.shl (local.get $n) (i32.const 3))))
    (global.set $__r_cost (i32.add (global.get $__r_cost) (local.get $n)))
    (block $done (loop $cell
      (br_if $done (i32.ge_u (local.get $p) (local.get $e)))
      (local.set $w (i64.load (local.get $p)))
      (local.set $c (i32.wrap_i64 (local.get $w)))
      (if (i32.and
            (i32.and (i64.eqz (i64.shr_u (local.get $w) (i64.const 32))) (i32.eqz (i32.and (local.get $c) (i32.const 7))))
            (i32.and (i32.ge_u (local.get $c) (global.get $__r_mark)) (i32.lt_u (local.get $c) (global.get $__r_top))))
        (then
          (call $__reach_end (i32.add (local.get $c) (i32.const 8)))
          (call $__reach_see (i64.load (local.get $c))))
        (else (call $__reach_see (local.get $w))))
      (local.set $p (i32.add (local.get $p) (i32.const 8)))
      (br $cell))))`

  // A count read off a header, held to what the memory below the top has room for.
  ctx.core.stdlib['__reach_fit'] = `(func $__reach_fit (param $p i32) (param $n i32) (param $stride i32) (result i32)
    (local $room i32)
    (if (i32.ge_u (local.get $p) (global.get $__r_top)) (then (return (i32.const 0))))
    (local.set $room (i32.div_u (i32.sub (global.get $__r_top) (local.get $p)) (local.get $stride)))
    (select (local.get $room) (local.get $n) (i32.gt_u (local.get $n) (local.get $room))))`

  // A block of the frame's ends at \`e\`: the heap stays above it.
  ctx.core.stdlib['__reach_end'] = `(func $__reach_end (param $e i32)
    (local.set $e (i32.and (i32.add (local.get $e) (i32.const 7)) (i32.const -8)))
    (if (i32.gt_u (local.get $e) (global.get $__r_top)) (then (local.set $e (global.get $__r_top))))
    (if (i32.gt_u (local.get $e) (global.get $__r_end)) (then (global.set $__r_end (local.get $e)))))`

  // Whether the block at \`off\`, one the frame made, is met for the first time.
  ctx.core.stdlib['__reach_new'] = `(func $__reach_new (param $off i32) (result i32)
    (local $i i32) (local $cell i32) (local $bit i32)
    (local.set $i (i32.shr_u (i32.sub (local.get $off) (global.get $__r_mark)) (i32.const 3)))
    (local.set $cell (i32.add (global.get $__r_bits) (i32.shr_u (local.get $i) (i32.const 3))))
    (local.set $bit (i32.shl (i32.const 1) (i32.and (local.get $i) (i32.const 7))))
    (if (i32.and (i32.load8_u (local.get $cell)) (local.get $bit)) (then (return (i32.const 0))))
    (i32.store8 (local.get $cell) (i32.or (i32.load8_u (local.get $cell)) (local.get $bit)))
    (i32.const 1))`

  // The table of properties a header names (its word with the mark of a
  // shadowed receiver cleared, module/collection.js): of a block the frame
  // made it waits like any value; of a receiver older than the frame, \`old\`,
  // it is walked at once, being as old and as written into.
  ctx.core.stdlib['__reach_props'] = () => `(func $__reach_props (param $w i64) (param $old i32)
    (local.set $w (i64.and (local.get $w) (i64.const -2)))
    (if (i32.eqz ${isBox('(local.get $w)')}) (then (return)))
    (if (i32.ne ${tagOf('(local.get $w)')} (i32.const ${PTR.HASH}))${recordsOn() ? `
      ;; an array's record (module/collection/record.js) holds its properties as a table does
      (then (if (i32.ne ${tagOf('(local.get $w)')} (i32.const ${PTR.RECORD})) (then (return))))` : ' (then (return))'})
    (if (i32.and (local.get $old) (i32.lt_u (i32.wrap_i64 (local.get $w)) (global.get $__r_mark)))
      (then (call $__reach_in (local.get $w) (i32.const 0)))
      (else (call $__reach_see (local.get $w)))))`

  // One value: the blocks its pointer names, and the values they hold. \`old\`:
  // a receiver the log names, older than the frame, whose own blocks are no
  // memory of the frame's but hold what the frame stored. The end of a block
  // counts whatever its start: an array made before the frame that stood at
  // the heap's top grew in place, past the frame's mark (module/array.js).
  // A block of the frame's own comes here off the stack, met once (`__reach_see`);
  // called directly, the value names memory older than the frame.
  ctx.core.stdlib['__reach_in'] = () => {
    const lane = collectionLaneBytes()
    // the table the runtime keeps for receivers with no header of their own, keyed by their address
    const table = keyedProps()
    const keyed = (off) => table ? `(if (f64.ne (global.get $__dyn_props) (f64.const 0))
      (then (call $__reach_props
        (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props)) (i64.reinterpret_f64 (f64.convert_i32_s ${off})))
        (i32.const 1))))` : ''
    return `(func $__reach_in (param $b i64) (param $old i32)
    (local $t i32) (local $aux i32) (local $off i32) (local $p i32) (local $n i32) (local $cap i32) (local $e i32) (local $c i32) (local $stride i32)
    (local.set $t ${tagOf('(local.get $b)')})
    (local.set $aux ${auxOf('(local.get $b)')})
    (local.set $off (i32.wrap_i64 (local.get $b)))
    (if (i32.lt_u (local.get $off) (i32.const 8)) (then
      ;; a closure that captured nothing keeps its properties by its function's index
      ${table ? `(if (i32.and (local.get $old) (i32.eq (local.get $t) (i32.const ${PTR.CLOSURE})))
        (then (if (f64.ne (global.get $__dyn_props) (f64.const 0))
          (then (call $__reach_props
            (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props)) (i64.reinterpret_f64 (f64.convert_i32_s (i32.sub (i32.const -1) (local.get $aux)))))
            (i32.const 1))))))` : ''}
      (return)))
    (if (i32.gt_u (local.get $off) (global.get $__r_top)) (then (return)))
    (if (local.get $old) (then ${keyed('(local.get $off)')}))
    (local.set $p (local.get $off))
    ;; a block that moved left its header behind, naming where it went: the header stays, the walk goes on
    (if (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${FORWARDING_MASK}))
      (then
        (block $live (loop $hop
          (br_if $live (i32.lt_u (local.get $p) (i32.const 8)))
          (br_if $live (i32.gt_u (local.get $p) (global.get $__r_top)))
          (br_if $live (i32.ne (i32.load (i32.sub (local.get $p) (i32.const 4))) (i32.const -1)))
          (call $__reach_end (local.get $p))
          (local.set $p (i32.load (i32.sub (local.get $p) (i32.const 8))))
          (br $hop)))
        (if (i32.or (i32.lt_u (local.get $p) (i32.const 16)) (i32.gt_u (local.get $p) (global.get $__r_top))) (then (return)))
        (if (i32.ne (local.get $p) (local.get $off))
          (then
            (if (i32.ge_u (local.get $p) (global.get $__r_mark))
              (then (if (i32.eqz (call $__reach_new (local.get $p))) (then (return)))))
            (if (local.get $old) (then ${keyed('(local.get $p)')}))))))

    ${bareOn() ? `;; an object that is its slots alone: the layout has their count (core/bare.js)
    (if (i32.eq (local.get $t) (i32.const ${PTR.OBJECT})) (then
      (local.set $n (call $__bare (local.get $b)))
      (if (local.get $n) (then
        (local.set $n (call $__reach_fit (local.get $p) (local.get $n) (i32.const 8)))
        (call $__reach_end (i32.add (local.get $p) (i32.shl (local.get $n) (i32.const 3))))
        (call $__reach_cells (local.get $p) (local.get $n))
        (return)))))` : ''}
    ;; cells under a header: an array's elements up to its length, an object's
    ;; slots, the slots of a closure's environment
    (if (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${(1 << PTR.ARRAY) | (1 << PTR.OBJECT) | (1 << PTR.CLOSURE) | (recordsOn() ? 1 << PTR.RECORD : 0)}))
      (then
        (local.set $cap (call $__reach_fit (local.get $p) (i32.load (i32.sub (local.get $p) (i32.const 4))) (i32.const 8)))
        (local.set $n (local.get $cap))
        (if (i32.eq (local.get $t) (i32.const ${PTR.ARRAY}))
          (then (if (i32.lt_u (i32.load (i32.sub (local.get $p) (i32.const 8))) (local.get $cap)) (then (local.set $n (i32.load (i32.sub (local.get $p) (i32.const 8))))))
            ;; an array of raw Numbers (its aux ARRAY_RAW) holds no pointer
            ${numericArraysOn() ? `(if (i32.and (local.get $aux) (i32.const ${ARRAY_RAW})) (then (local.set $n (i32.const 0))))` : ''}))
        (call $__reach_end (i32.add (local.get $p) (i32.shl (local.get $cap) (i32.const 3))))
        (if (i32.ge_u (local.get $p) (i32.const 16)) (then (call $__reach_props (i64.load (i32.sub (local.get $p) (i32.const 16))) (local.get $old))))
        (call $__reach_cells (local.get $p) (local.get $n))
        (return)))

    (if (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${(1 << PTR.HASH) | (1 << PTR.SET) | (1 << PTR.MAP)}))
      (then
        ;; a Set's and a Map's own properties hang at the address their pointer names, moved or not
        (if (i32.and (i32.ne (local.get $t) (i32.const ${PTR.HASH})) (i32.ge_u (local.get $off) (i32.const 16)))
          (then (call $__reach_props (i64.load (i32.sub (local.get $off) (i32.const 16))) (local.get $old))))
        (local.set $e (select (i32.const ${SET_ENTRY}) (i32.const ${MAP_ENTRY}) (i32.eq (local.get $t) (i32.const ${PTR.SET}))))
        ;; a HASH's slots carry the hash lane after them; a Set's or a Map's
        ;; block's stride follows its buckets (module/collection/ordered.js ordStride)
        (local.set $stride (select (i32.const ${MAP_ENTRY + lane}) ${ordStrideWat('(local.get $e)')} (i32.eq (local.get $t) (i32.const ${PTR.HASH}))))
        (local.set $cap (call $__reach_fit (local.get $p) (i32.load (i32.sub (local.get $p) (i32.const 4))) (local.get $stride)))
        (call $__reach_end (i32.add (local.get $p) (i32.mul (local.get $cap) (local.get $stride))))
        (local.set $c (local.get $p))
        ;; a Set's or a Map's entries end at its appended count (none of a block cut short)
        (if (i32.ne (local.get $t) (i32.const ${PTR.HASH}))
          (then (local.set $cap (select
            (i32.load (i32.sub (i32.add (local.get $p) (i32.mul (local.get $cap) (local.get $stride))) (i32.const 4)))
            (i32.const 0)
            (i32.eq (local.get $cap) (i32.load (i32.sub (local.get $p) (i32.const 4))))))))
        (local.set $n (i32.add (local.get $p) (i32.mul (local.get $cap) (local.get $e))))
        (global.set $__r_cost (i32.add (global.get $__r_cost) (i32.mul (local.get $cap) (i32.const 3))))
        (block $done (loop $entry
          (br_if $done (i32.ge_u (local.get $c) (local.get $n)))
          (if (i64.ne (i64.load (local.get $c)) (i64.const 0))
            (then
              (call $__reach_see (i64.load offset=8 (local.get $c)))
              (if (i32.eq (local.get $e) (i32.const ${MAP_ENTRY})) (then (call $__reach_see (i64.load offset=16 (local.get $c)))))))
          (local.set $c (i32.add (local.get $c) (local.get $e)))
          (br $entry)))
        (return)))

    (if (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
      (then
        ;; a slice names bytes inside another string, their count in its pointer
        (if (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_BIT}))
          (then (local.set $n (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_LEN_MASK}))))
          ;; (a build's buffer, layout.js STR_CAP_BIT, is kept to its capacity, the word two before its length)
          (else (local.set $n (i32.load (i32.sub (local.get $p) ${buildsOn() ? `(select (i32.const 16) (i32.const 4) (i32.and (local.get $aux) (i32.const ${STR_CAP_BIT})))` : '(i32.const 4)'})))))
        (call $__reach_end (i32.add (local.get $p) (i32.shl (call $__reach_fit (local.get $p) (local.get $n) (i32.const 2)) (i32.const 1))))
        (return)))

    (if (i32.eq (local.get $t) (i32.const ${PTR.BIGINT}))
      (then ${wideBig() ? `(call $__reach_see (i64.load (local.get $p)))
        (call $__reach_end (i32.add (local.get $p) (select
          (i32.add (i32.const 12) (i32.shl (i32.and (i32.load offset=8 (local.get $p)) (i32.const 0x7fffffff)) (i32.const 2)))
          (i32.const 8) (i32.and (local.get $aux) (i32.const 1)))))` : '(call $__reach_end (i32.add (local.get $p) (i32.const 8)))'} (return)))

    ;; a typed array and a buffer hold numbers; a view names the block its bytes lie in
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.TYPED})) (i32.ne (i32.and (local.get $aux) (i32.const 8)) (i32.const 0)))
      (then
        (call $__reach_end (i32.add (local.get $p) (i32.const 16)))
        (local.set $c (i32.load offset=8 (local.get $p)))
        (if (i32.and (i32.ge_u (local.get $c) (global.get $__r_mark)) (i32.le_u (local.get $c) (global.get $__r_top)))
          (then (call $__reach_end (i32.add (local.get $c) (call $__reach_fit (local.get $c) ${byteRoomWat('(local.get $c)')} (i32.const 1))))))
        (return)))
    (call $__reach_end (i32.add (local.get $p) (call $__reach_fit (local.get $p) ${byteRoomWat('(local.get $p)')} (i32.const 1))))
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.TYPED})) (i32.ge_u (local.get $p) (i32.const 16)))
      (then (call $__reach_props (i64.load (i32.sub (local.get $p) (i32.const 16))) (local.get $old)))))`
  }

  // Where the heap goes as the outermost frame that ran an escape returns:
  // the end of the highest block reached, or its top where the frame keeps all.
  ctx.core.stdlib['__survive'] = () => {
    const has = (g) => ctx.scope.globals.has(g)
    // what the durable log made of the frame's memory (module/core/durable-log.js), named by globals alone
    const block = (g, size) => has(g) ? `(if (i32.and (i32.ge_u (global.get $${g}) (local.get $mark)) (i32.lt_u (global.get $${g}) (local.get $top)))
      (then (call $__reach_end (i32.add (global.get $${g}) ${size}))))` : ''
    const records = has('__durable_arr_log') ? `(local.set $p (global.get $__durable_arr_log))
    (block $done (loop $rec
      (br_if $done (i32.or (i32.lt_u (local.get $p) (local.get $mark)) (i32.ge_u (local.get $p) (local.get $top))))
      ;; an array's record holds its count of words at 8, an object field's (its address odd) its cells at 12
      (call $__reach_end (i32.add (i32.add (local.get $p) (i32.const 16)) (i32.shl
        (call $__reach_fit (local.get $p)
          (select (i32.load offset=12 (local.get $p)) (i32.load offset=8 (local.get $p)) (i32.and (i32.load offset=4 (local.get $p)) (i32.const 1)))
          (i32.const 8))
        (i32.const 3))))
      (local.set $p (i32.load (local.get $p)))
      (br $rec)))` : ''
    return `(func $__survive (param $mark i32) (result i32)
    (local $top i32) (local $p i32) (local $e i32) (local $s0 i32) (local $b i64)
    (local.set $top ${heap})
    (global.set $__r_cost (i32.const 0))
    (if (i32.or (i32.eqz (global.get $__esc)) (i32.lt_s (global.get $__rootn) (i32.const 0))) (then (return (local.get $top))))
    (if (i32.ge_u (local.get $mark) (local.get $top)) (then (return (local.get $top))))
    ;; above the heap: a bit for each word the frame allocated, then the stack of values to walk
    (local.set $s0 (i32.add (local.get $top) (i32.and (i32.add (i32.shr_u (i32.sub (local.get $top) (local.get $mark)) (i32.const 6)) (i32.const 15)) (i32.const -8))))
    (if (i32.lt_u (local.get $s0) (local.get $top)) (then (return (local.get $top))))
    (if (i32.eqz (call $__reach_room (i32.add (local.get $s0) (i32.const 64)))) (then (return (local.get $top))))
    (memory.fill (local.get $top) (i32.const 0) (i32.sub (local.get $s0) (local.get $top)))
    (global.set $__r_mark (local.get $mark))
    (global.set $__r_top (local.get $top))
    (global.set $__r_bits (local.get $top))
    (global.set $__r_sp (local.get $s0))
    (global.set $__r_end (local.get $mark))
    ;; the durable log's blocks, where the frame made them
    ${block('__durable_fwd_buf', '(i32.mul (global.get $__durable_fwd_cap) (i32.const 12))')}
    ${has('__heap_reset') ? block('__durable_arr_seen', '(i32.add (i32.shr_u (i32.sub (global.get $__heap_reset) (global.get $__durable_skip)) (i32.const 6)) (i32.const 1))') : ''}
    ${records}
    ;; the log's entries, where the program logs any (a loop's release walks from the durable log alone where none does)
    (if (global.get $__roots) (then
    (local.set $p (global.get $__roots))
    (local.set $e (i32.add (local.get $p) (i32.const ${ROOT_LOG_BYTES})))
    (block $walked (loop $root
      (br_if $walked (i32.ge_u (local.get $p) (local.get $e)))
      (local.set $b (i64.load (local.get $p)))
      (if (i64.ne (local.get $b) (i64.const 0)) (then
      (if (i64.eqz (i64.shr_u (local.get $b) (i64.const 32)))
        ;; a cell: the value it holds
        (then (call $__reach_see (i64.load (i32.wrap_i64 (local.get $b)))))
        (else (if (i32.lt_u (i32.wrap_i64 (local.get $b)) (local.get $mark))
          (then (call $__reach_in (local.get $b) (i32.const 1)))
          (else (call $__reach_see (local.get $b))))))))
      (local.set $p (i32.add (local.get $p) (i32.const 8)))
      (br $root)))))
    (block $done (loop $next
      (br_if $done (i32.le_u (global.get $__r_sp) (local.get $s0)))
      (global.set $__r_sp (i32.sub (global.get $__r_sp) (i32.const 8)))
      (call $__reach_in (i64.load (global.get $__r_sp)) (i32.const 0))
      (br $next)))
    ;; the stack found no room: nothing is known of what it left unwalked
    (if (i32.eqz (global.get $__r_sp)) (then (return (local.get $top))))
    ${DBG_POISON ? '(memory.fill (global.get $__r_end) (i32.const 255) (i32.sub (local.get $top) (global.get $__r_end)))' : ''}
    (global.get $__r_end))`
  }
}

/**
 * What a loop gives back as it runs (emit/control-flow.js loopState). Its rounds ask one comparison,
 * of the heap with the local `due`; past it the loop calls `__loop_due`, which answers the next.
 *
 * Its first call opens the loop: a record on the heap takes what the escape flag, the log and their
 * floor stood at, and the loop starts its own. What its rounds made before lies below its marks and
 * stays, as what ran before the loop does: a loop that makes little, a walk of three elements, never
 * opens. Open, the loop has a state of its own whatever stood before it: a flag another loop or a
 * frame lowered says nothing of its rounds, a log no frame reads is opened (the heap's top the base,
 * so no frame inside empties it as an outermost one does), and the lowest receiver the log lost
 * (`$__root_lost`) is one its own rounds told of. The records nest as the loops do (`$__lrec`, the
 * innermost): a loop opens in its own round, those inside it closed. The outermost's stands below the
 * heap's start, one at a time as it is: a call that opens a loop and keeps what the loop made keeps no
 * record under it.
 *
 * A loop that releases (LOOP.RELEASES) gives back what its rounds made since its mark (FROM) and no
 * escape reached: where the flag stands at or above the mark, every escape since wrote into memory
 * the rounds made, which goes with it; else the walk from the log keeps what the escapes reached, as
 * an outermost frame's does, and the next rounds start above it, their receivers logged. The flag it
 * read is cleared, so an escape one round made (a cache filled once) leaves the next free to give
 * their memory back; the lowest so taken is kept in `$__esc_held`, which the loop's end puts back
 * into the flag. A compaction moves what a mark names (`$__gc_epoch` counts them): the release after
 * one keeps all and starts a mark of its own.
 *
 * A walk reads the old receivers the log names whole, so a loop that files what it makes in a table
 * of a thousand slots would walk them once per RELEASE_BYTES, a third of its time: its rounds make
 * WALK_WORTH bytes for each word the last walk read before the next, to the slack a compaction waits
 * for and twice what was read past it, as there.
 *
 * A loop that compacts (LOOP.COMPACTS, optimize/loop-compact.js) is answered DUE.WALK past its
 * threshold: its site holds the roots. Its walk reads the log (LOOP.LOGS) where a round stores into
 * heap blocks: a store of a value the loop made into memory older than the loop is a way into what
 * the compaction moves, and the loop's locals may name that memory no longer.
 *
 * In a program that catches, the lowest flag a handler reads (`$__esc_low`) is the loop's own too: a
 * handler inside a round takes what the frames of that round left it, not what an earlier round did.
 */
const WALK_WORTH = 256, WALK_SLACK = 2 * 1024 * 1024
export const registerLoops = () => {
  const { PREV, KIND, BASE, IBASE, HELD, ESC, LOST, LOW, EPOCH, FROM, WINDOW, MARK, THRESHOLD, BYTES, OUTER } = LOOP_RECORD
  const g = (name) => `(global.get $__${name})`, set = (name, v) => `(global.set $__${name} ${v})`
  const at = (o) => `(i32.load offset=${o} (local.get $rec))`, put = (o, v) => `(i32.store offset=${o} (local.get $rec) ${v})`
  const lower = (name, v) => `(if (i32.lt_u ${v} ${g(name)}) (then ${set(name, v)}))`
  // (realized after emission, which tells what its loops do: a question every one answers alike is not asked)
  const some = (bits) => [...ctx.plans.loopKinds].some(k => k & bits), every = (bits) => [...ctx.plans.loopKinds].every(k => k & bits)
  const where = (bits, kind, body) => !some(bits) ? '' : every(bits) ? body : `(if (i32.and ${kind} (i32.const ${bits})) (then ${body}))`
  const SCOPED = LOOP.RELEASES | LOOP.LOGS
  // (and whether it catches: with no handler no frame hands its flag over)
  const low = () => ctx.plans.catches && ctx.scope.globals.has('__esc_low')
  ctx.core.stdlib['__loop_open'] = () => `(func $__loop_open (param $kind i32) (param $win i32) (result i32)
    (local $rec i32)
    (local.set $rec (if (result i32) ${g('lrec')} (then (call $__alloc (i32.const ${BYTES}))) (else (i32.sub ${g('heap_start')} (i32.const ${OUTER})))))
    ${put(PREV, g('lrec'))} ${[LOOP.RELEASES, SCOPED].some(bits => some(bits) && !every(bits)) ? put(KIND, '(local.get $kind)') : ''}
    ${set('lrec', '(local.get $rec)')}
    ${where(SCOPED, '(local.get $kind)', `
      ${put(BASE, g('base'))} ${put(IBASE, g('ibase'))} ${put(HELD, g('esc_held'))} ${put(ESC, g('esc'))} ${put(LOST, g('root_lost'))}
      (if (i32.eq ${g('base')} (i32.const -1))
        (then (call $__root_reset) ${set('base', g('heap'))}))
      ${set('ibase', g('heap'))}
      ${low() ? `${put(LOW, g('esc_low'))} ${set('esc_low', '(i32.const -1)')}` : ''}
      ${set('esc_held', '(i32.const -1)')}
      ${set('esc', '(i32.const -1)')}
      ${set('root_lost', '(i32.const -1)')}`)}
    ${put(EPOCH, g('gc_epoch'))} ${put(FROM, g('heap'))} ${put(WINDOW, `(i32.const ${RELEASE_BYTES})`)}
    ;; (no threshold where the loop does not compact; one past the address space is its end)
    ${some(LOOP.COMPACTS) ? `${put(MARK, g('heap'))}
    (local.set $win (select (i32.add ${g('heap')} (local.get $win)) (i32.const -8) (i32.and (local.get $kind) (i32.const ${LOOP.COMPACTS}))))
    ${put(THRESHOLD, `(select (i32.const -8) (local.get $win) (i32.lt_u (local.get $win) ${g('heap')}))`)}` : ''}
    (local.get $rec))`
  // The rounds since the mark given back, as far as no escape reached them.
  ctx.core.stdlib['__loop_give'] = () => `(func $__loop_give (param $rec i32)
    (local $top i32) (local $w i32)
    (local.set $top ${at(FROM)})
    (local.set $w (i32.const ${RELEASE_BYTES}))
    ;; (what an enumeration cache names may go with the rounds: its epoch moves, as at a reset)
    ${ctx.runtime.enumcConsumed ? set('enumc_epoch', `(i32.add ${g('enumc_epoch')} (i32.const 1))`) : ''}
    (if (i32.ge_u ${g('esc')} (local.get $top))
      (then ${DBG_POISON ? `(memory.fill (local.get $top) (i32.const 255) (i32.sub ${g('heap')} (local.get $top)))` : ''})
      (else
        (local.set $top (call $__survive (local.get $top)))
        (if (i32.gt_u ${g('r_cost')} (i32.const ${RELEASE_BYTES / WALK_WORTH})) (then (local.set $w (i32.mul ${g('r_cost')} (i32.const ${WALK_WORTH})))))
        (if (i32.gt_u ${g('r_cost')} (i32.const ${WALK_SLACK / (WALK_WORTH - 16) | 0})) (then (local.set $w (i32.add (i32.const ${WALK_SLACK}) (i32.shl ${g('r_cost')} (i32.const 4))))))
        (if (i32.gt_u (local.get $top) ${g('ibase')}) (then ${set('ibase', '(local.get $top)')}))))
    ${set('heap', '(local.get $top)')}
    ${ctx.plans.logSites ? '(call $__root_drop (local.get $top))' : ''}
    ${put(FROM, '(local.get $top)')} ${put(WINDOW, '(local.get $w)')}
    ${lower('esc_held', g('esc'))}
    ${low() ? set('esc_low', '(i32.const -1)') : ''}
    ${set('esc', '(i32.const -1)')})`
  // The heap address past which the loop acts next: its threshold, or where its next release is due before that
  // (`kind`: what the site that asks does, and a release only where the record was opened for one; a site with none would
  // be told of it for ever).
  ctx.core.stdlib['__loop_next'] = () => `(func $__loop_next (param $rec i32) (param $kind i32) (result i32)
    (local $t i32) (local $r i32)
    (local.set $t ${some(LOOP.COMPACTS) ? at(THRESHOLD) : '(i32.const -8)'})
    ${where(LOOP.RELEASES, at(KIND), `(if (i32.and (local.get $kind) (i32.const ${LOOP.RELEASES})) (then
      (local.set $r (i32.add ${at(FROM)} ${at(WINDOW)}))
      (if (i32.and (i32.ge_u (local.get $r) ${at(FROM)}) (i32.lt_u (local.get $r) (local.get $t))) (then (local.set $t (local.get $r))))))`)}
    (i32.or (i32.and (local.get $t) (i32.const -8)) (i32.const ${DUE.OPEN})))`
  // `hold`: the round is about to leave. It opens nothing and asks no walk (what it leaves is the loop's result; the loop's
  // end asks its own, optimize/loop-compact.js), and releases nothing where what the round before made is carried out of
  // the loop (LOOP.KEEPS, frame-effects.js carriedBindings).
  ctx.core.stdlib['__loop_due'] = () => `(func $__loop_due (param $due i32) (param $kind i32) (param $win i32) (param $hold i32) (result i32)
    (local $rec i32)
    (if (i32.eqz (i32.and (local.get $due) (i32.const ${DUE.OPEN}))) (then
      (if (local.get $hold) (then (return (i32.const -8))))
      (return (call $__loop_next (call $__loop_open (local.get $kind) (local.get $win)) (local.get $kind)))))
    (local.set $rec ${g('lrec')})
    ${where(LOOP.RELEASES, at(KIND), `(if (i32.and (i32.and (local.get $kind) (i32.const ${LOOP.RELEASES})) (i32.or (i32.eqz (local.get $hold)) (i32.eqz (i32.and (local.get $kind) (i32.const ${LOOP.KEEPS}))))) (then
      (if (i32.ne ${at(EPOCH)} ${g('gc_epoch')})
        (then ${put(EPOCH, g('gc_epoch'))} ${put(FROM, g('heap'))} (if (i32.gt_u ${g('heap')} ${g('ibase')}) (then ${set('ibase', g('heap'))})))
        (else (if (i32.gt_u (i32.sub ${g('heap')} ${at(FROM)}) ${at(WINDOW)}) (then (call $__loop_give (local.get $rec))))))))`)}
    (if (local.get $hold) (then (return (i32.const ${-8 | DUE.OPEN}))))
    ${some(LOOP.COMPACTS) ? `(if (i32.gt_u ${g('heap')} ${at(THRESHOLD)}) (then (return (i32.const ${DUE.OPEN | DUE.WALK}))))` : ''}
    (call $__loop_next (local.get $rec) (local.get $kind)))`
  // An open loop's end, or a return or a branch out of it: the lowest of the flag, of what the loop's releases took and of
  // the flag it found put back into the flag (through the held lowest: link reads that as no lowering); the held lowest, the
  // base and the log's floor as they were; the lowest receiver lost, the loop's and before it; and the record given back
  // where the loop left nothing above it.
  // (`due`: the loop's; one never opened has nothing to close)
  ctx.core.stdlib['__loop_close'] = () => `(func $__loop_close (param $due i32)
    (local $rec i32)
    (if (i32.eqz (i32.and (local.get $due) (i32.const ${DUE.OPEN}))) (then (return)))
    (local.set $rec ${g('lrec')})
    ${set('lrec', at(PREV))}
    ${where(SCOPED, at(KIND), `
      ${lower('esc_held', at(ESC))}
      ${lower('esc', g('esc_held'))}
      ${set('esc_held', at(HELD))}
      ${set('base', at(BASE))}
      ${set('ibase', at(IBASE))}
      ${low() ? lower('esc_low', at(LOW)) : ''}
      ${lower('root_lost', at(LOST))}`)}
    (if (i32.eq ${g('heap')} (i32.add (local.get $rec) (i32.const ${BYTES}))) (then ${set('heap', '(local.get $rec)')})))`
  // The loops an exception left, closed by the handler that took it: those whose records lie past `held`, the one open as
  // its `try` began. The host closes so what a call of its own that threw left open (interop.js `leave`): it asks the one
  // open as that call begins, past which there is none.
  ctx.core.stdlib['__loop_left'] = `(func $__loop_left (export "__jz_unwind") (param $held i32) (result i32)
    (call $__loop_unwind (local.get $held))
    ${g('lrec')})`
  ctx.core.stdlib['__loop_unwind'] = `(func $__loop_unwind (param $held i32)
    (block $done (loop $next
      (br_if $done (i32.le_u ${g('lrec')} (local.get $held)))
      (call $__loop_close (i32.const ${DUE.OPEN}))
      (br $next))))`
}

/** Whether the program keeps properties in the runtime's table by address
 *  (module/collection.js): `__dyn_set_own` alone writes it, called by `__dyn_set`
 *  and directly (an array's store under a Number, `__arr_set_num`; a store of
 *  an unproven receiver, `__arr_typed_obj_set_idx_tail`). */
const keyedProps = () => ctx.scope.globals.has('__dyn_props') && (ctx.core.includes.has('__dyn_set') || ctx.core.includes.has('__dyn_set_own')) && ctx.core.stdlib['__ihash_get_local'] != null

/** What each kernel of the walk calls. */
export const REACH_DEPS = {
  __root: [],
  __root_reset: [],
  __root_drop: [],
  __esc_cell: ['__esc_at', '__root'],
  __esc_root: ['__root'],
  __reach_see: ['__reach_room', '__reach_new'],
  __reach_cells: ['__reach_see', '__reach_end'],
  __reach_props: ['__reach_see', '__reach_in'],
  __reach_in: () => [...bareDeps(), '__reach_new', '__reach_end', '__reach_fit', '__reach_cells', '__reach_see', '__reach_props', ...(keyedProps() ? ['__ihash_get_local'] : [])],
  __survive: ['__reach_room', '__reach_end', '__reach_fit', '__reach_see', '__reach_in'],
  __loop_open: ['__alloc', '__root_reset'],
  __loop_give: () => ['__survive', ...(ctx.plans.logSites ? ['__root_drop'] : [])],
  __loop_next: [],
  __loop_due: () => ['__loop_open', ...([...ctx.plans.loopKinds].some(k => k & LOOP.RELEASES) ? ['__loop_give'] : []), '__loop_next'],
  __loop_close: [],
  __loop_unwind: ['__loop_close'],
  __loop_left: ['__loop_unwind'],
}
