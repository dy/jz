/**
 * Arena rewind on the tape: a function that allocates only for its own
 * result restores the heap pointer before it returns, so a call leaves no
 * garbage. A function qualifies when its record allows it (one scalar result
 * that is not a pointer: `rewindable` maps its name to the result type) and
 * no value it allocated outlives its frame.
 *
 * Whether one does is, for most frames, known only as the call runs. The
 * escape flag `$__esc` holds the lowest address an escape wrote into since it
 * was cleared: all ones while none ran, zero after an escape with no address
 * (a module binding, a host that may keep what it is handed, a module-wide
 * table). Every escape lowers it where it runs: the sites of the frame census
 * (compile/analyze/frame-effects.js, emitted by emit/dispatch.js), and here
 * what the tape finds at one instruction: a write of a global that is no
 * scratch, a call handing a host import a value, a `call_ref`, and in a
 * runtime kernel a store through an address a global reaches (a kernel filing
 * a value into a module-wide table). A frame that may reach such code
 * (`tapeFlag`, a fixpoint over the call graph) saves the flag at entry and
 * clears it, and at return restores the heap when the flag stands at or
 * above the frame's own mark: every write went into memory the frame made,
 * which goes with it. The lower of the flag and the saved one then stands
 * for the caller, whose mark is lower still. A frame that reaches none
 * restores outright. The first such frame on the stack leaves its mark in
 * `$__base` while it runs: a stored value below it was made before every
 * frame that reads the flag, and its store lowers nothing (module/core.js
 * `__esc_new`).
 *
 * So a call is no escape in itself: a `call` runs its callee, a
 * `call_indirect` a function the table holds (in a function whose closure
 * calls the census resolved, the closures those calls may run,
 * `closureTargets`, and whatever the table holds besides closures), and what
 * they run lowers the flag. Only a table holding a function the module does
 * not define flags the indirect call itself.
 *
 * Three verdicts are known before the call. `unsafe`: every call escapes
 * with no address (the census's `arenaUnsafe`, or here an escape every call
 * runs: no `if` arm holds it, and nothing before it leaves by a return or by
 * a branch to a label around both; a loop branching to its own head leaves
 * nothing), so the frame never restores, nor does a caller's that calls it
 * on every call. `keeps`: every call writes into storage older than the
 * frame, which never restores; a caller's may.
 * `entry`: the frame has an escape at no instruction (a site the emitter did
 * not flag, a body the census never walked); the flag goes to zero as the
 * frame is entered. A tail call out of the frame leaves before the epilogue:
 * the frame is not rewound.
 *
 * The protocol is paid where it may free something: by a frame with a reason
 * of its own (`conditional`: a census site, or a flag lowered in censused
 * code it reaches) and by every exported frame, the one a host calls block
 * after block; an inner frame only a runtime kernel's rare path flags keeps
 * its heap until the frame around it returns. The flag has four readers: a
 * frame rewritten here to restore by it, the host, for a function whose
 * calls it releases (`exportInner`), a loop's release of its iterations and a
 * phase checkpoint (`reader`). Its writes in functions no reader reaches are
 * dropped, and with them, where the module has no reader, the flag itself.
 * A lowering matters only to a reader it runs inside of: a reader clears the
 * flag (saving it) as its window opens and reads it as the window closes, so
 * what it reads ran in code its function reaches by calls, the table or a
 * closure. A reader around another reads the inner one's lowerings too (the
 * inner leaves the lower of the flag and the one it saved) and reaches all
 * the inner one does. A frame or a loop without a protocol saves and clears
 * nothing, its lowerings going to the flag as the readers around it read it.
 * So a reader taken away (a rewind this pass declines, a release
 * optimize/quiet-loops.js drops) only gives back less, and the lowerings it
 * alone reached go with it: no reader left could read them.
 *
 * The rewrite saves the heap pointer into a local at entry and, at every
 * `return` and at the fall-through, moves the result into a local, restores
 * the pointer and yields the local. `return` is stack-polymorphic, so the
 * value is what gets wrapped, never the return itself.
 *
 * The same proof, allocating or not, is what lets the host release a call's
 * argument copies after it (interop.js, the `jz:release` section): a frame
 * that keeps nothing it made keeps none of what it was handed either, since
 * the census counts a parameter as outer storage and every store of one as
 * an escape. The pass returns those functions; `optimize.arenaRewind: false`
 * (the levels without the rewind) proves them without rewriting any.
 *
 * Each sweep over the module's functions is a phase where the compiler
 * hosting the compile asks for one (`phase`, scripts/self.js
 * checkpointPhase): what a sweep made and left unreached goes before the
 * next runs. On the compiler's own module the pass allocates gigabytes
 * (6.9 GB under V8), more than a wasm32 heap holds; its records and the
 * tape are what outlive a sweep.
 *
 * Every frame still takes the lower of its mark and the base as it is entered: the base a frame
 * finds can stand above its mark (leaving it as it stood freed a string a module binding held,
 * test/number.js under `alloc: false`).
 *
 * Truly shared memory (`sharedMemory`) rewinds nothing: one thread's restore would discard every
 * other thread's allocations.
 *
 * @module optimize/arena-rewind
 */
import { T, NONE, OP_NUM, intern, text, walk, node, str, num, push, clone, insertAfter, remove, fromWat } from '../ir/tape.js'
import { T as MARK } from '../ast.js'
import { hostName } from '../function.js'
import { ROUNDS } from './recursion-loops.js'
import { LOOP as DOES } from '../../layout.js'

// JZ_DEBUG_POISON=1: a rewound frame overwrites what it frees, so a pointer
// kept into it reads all ones where it would read what the freed block held
// until the next allocation took its place. A check of the proof, off in use.
const DBG_POISON = typeof process !== 'undefined' && process.env?.JZ_DEBUG_POISON === '1'
// JZ_DEBUG_ESC=1: the lowerings this pass inserts tell the host which one ran
// (`env.__esc_note(id)`, as the emitter's sites do, emit/dispatch.js), the ids
// from 100000 on listed on stderr.
const DBG_ESC = typeof process !== 'undefined' && process.env?.JZ_DEBUG_ESC === '1'
let escNotes = 100000

const ARENA_SAFE = [
  '$__alloc', '$__alloc_hdr', '$__alloc_hdr_n', '$__mkptr',
  '$__ptr_offset', '$__ptr_type', '$__ptr_aux',
  '$__len', '$__cap', '$__typed_shift', '$__typed_data',
]
const DECLS = ['export', 'import', 'type', 'param', 'result', 'local']

// Globals whose writes are not state a rewind could strand: the heap pointer
// and its limits (a write is an allocation or a growth); the error
// transport, written on every throw path before the trap or the exception
// that leaves the frame and read by the host only after a trap; and the
// collection insertion stamp (module/collection/upsert.js), a counter that
// only ever grows.
// The heap's own globals, and the property caches a rewind leaves valid: the
// inline caches (module/collection.js, optimize/devirt.js) key on the schema
// id in a pointer's high word, never on an address; the dynamic-get cache
// (the last header-less receiver's address and its properties in the global
// table) is kept coherent by every writer of that table, which no rewound
// frame reaches (a store through a global is vetoed below), so an address a
// rewind reuses reads what the table holds for it. The epoch counter of the
// for-in key caches (`__enumc_epoch`, ENUMC below) only makes a cache miss,
// which strands nothing. The count a collection's ordering leaves for
// its caller (`__coll_order_n`, module/core.js) is a number read at once, as
// are the bucket and the hash a table's probe leaves for the insert after it
// (`__find_b`, `__find_h`, collection/ordered.js genOrdFind) and the index a
// cursor's step leaves for its walk (`__coll_i`, genCollStep): counted as
// escapes, every lookup of a Map a flag's reader reached set the flag to zero.
// Scratch of one call of the runtime, set anew before it is read: the JSON
// writer's buffer, position and depth and the parser's input and cursor
// (module/json.js: `__stringify` and `__jp` start each from their own), the
// argument array a call publishes for its callee's rest parameter
// (`__closure_spill`, module/function.js). Numbers the runtime keeps: the
// random generator's state, a regex's last index and its groups' bounds.
const HEAP_GLOBALS = new Set(['$__heap', '$__heap_end', '$__heap_end64', '$__heap_start', '$__heap_reset', '$__jz_last_err_bits', '$__seq',
  '$__ic_found_slot', '$__ic_found_hi', '$__dyn_get_cache_off', '$__dyn_get_cache_props', '$__enumc_epoch', '$__coll_order_n', '$__find_b', '$__find_h', '$__coll_i', '$__esc', '$__base', '$__esc_low',
  '$__jbuf', '$__jstack', '$__jscap', '$__jpos', '$__jcap', '$__jgap', '$__jgaplen', '$__jdepth', '$__jsp', '$__jpstr', '$__jplen', '$__jppos', '$__jp_err',
  '$__closure_spill', '$math.rng_state', '$math.rng_seeded',
  '$__roots', '$__rootn', '$__root_hi', '$__root_lost', '$__root_held', '$__rootl', '$__ink', '$__r_mark', '$__r_top', '$__r_bits', '$__r_sp', '$__r_lim', '$__r_end', '$__r_cost', '$__lrec', '$__ibase', '$__gc_epoch', '$__esc_held',
  // the reset's log (module/core/durable-log.js; who lowers the flag for each writer, CENSUS_SITED), the table it saved last and the field it was asked last
  '$__durable_arr_seen', '$__durable_arr_log', '$__durable_tbl_last', '$__durable_obj_last',
  // the park lane's cursors (module/core.js): scratch above the heap a phase checkpoint writes and reads back at once
  '$__park_base', '$__park_cursor', '$__park_read'])
const IC_SITE = /^\$__ic_(hi|slot)\d+$/, REGEX_STATE = /^\$__re_(lastIndex_\d+|g\d+_(start|end))$/
// The compaction's own state and the host's pin (module/core/compact.js): no value of the program's.
const GC_STATE = /^\$__(g_\w+|pin|gc_tbl|stubs|stubn|stub_lost)$/
// The for-in enumeration caches (module/object.js, core.js `__hash_keys_ro`):
// every read of one asks the epoch first, and a frame or a round that filled
// one moves the epoch as it restores (`epochBump`), as a loop's release by the
// flag, a compaction, `__clear` and a phase's rewind do.
const ENUMC = /^\$__enumc_(off|len|ep|arr)\d*$/
const heapScratch = (name) => HEAP_GLOBALS.has(name) || IC_SITE.test(name) || REGEX_STATE.test(name) || ENUMC.test(name) || GC_STATE.test(name)
const NO_NAMES = new Set()
// The durable-heap log (module/core/durable-log.js) allocates in the running
// frame when a durable (pre-init) array, table or slot is grown, mutated in
// place, or handed a value, and links what it made where a global names it: no
// frame may restore over it, so the flag goes below the frame's mark where the
// log allocates. A function added that allocates what the log names goes in
// this table, with who lowers the flag for it:
//
//   function               allocates in the frame       lowers the flag
//   __durable_arr_snap     a record, the bitmap         the store's census site: an element store's
//                                                       own (durableArrSnapNode), a helper's call on
//                                                       a receiver not the frame's, which lowers as
//                                                       the store allocates (siteGrown)
//   __durable_tbl_snap     a record, the bitmap         the census site of the table's write, as
//                          (through words_snap)         the array's helpers; and words_snap
//   __durable_fwd_log      the relocation buffer        the census site of the growth or the length
//                                                       write, as the array's helpers
//   __durable_words_snap   a record, the bitmap         itself, to the words saved: the dynamic
//                                                       store's arm calls it for a field store of a
//                                                       shape a delete reaches, which the census reads
//                                                       as a fixed slot taking a number, no site
//   __durable_obj_snap     a record, the bitmap         itself, to the field, and to zero at its
//                                                       bitmap's store, a kernel's store outside
//   __durable_cell_snap    through obj_snap             obj_snap (ROUND_ALLOCS)
//   __durable_arr_heal,    nothing: the reset's undo,   none
//   __durable_fwd_heal     run as the heap rewinds
//   __durable_state        nothing: a checkpoint reads  none (PARK_CALLS)
//
// `CENSUS_SITED`: the functions every call of which stands behind a census
// site, a caller's census counting none of them (a helper whose durable arm
// runs on the receiver its call site hands it reads no flag for it, so a
// frame filling a fresh array, or a loop building a fresh Map an iteration,
// restores outright), and the heals. A path no site stands at goes under the
// census as the functions that lower the flag themselves do (their callers
// then read the flag): the mask save of 78d702b54 was one, its records freed by
// a frame storing numbers, the next frame's, made at the same addresses,
// linked to them in a cycle the walk of the log followed without end, and the
// bits a later call set in the freed bitmap landed in a string it made. Their
// stores into the log's own memory (the record, the bitmap) and those of the
// sited ones need no flag at zero (`storesOutside`): each lowers it to its
// address and the walk of a frame's escapes keeps that memory by the globals
// (module/core/reach.js `__survive`); an object's record stays a kernel's
// store outside, as the value a kernel's arm stores beside it has no site.
const CENSUS_SITED = /^\$__durable_(arr_snap|tbl_snap|fwd_log|arr_heal|fwd_heal)$/
const LOG_LOWERS = '$__durable_words_snap'
// A captured cell's record (module/core/durable-log.js `__durable_cell_snap`)
// lowers the flag where it allocates, and what it allocates is the round's,
// not the frame's: a call of it reaches a lowering, as any field record's
// does, and allocates nothing of its caller's.
const ROUND_ALLOCS = new Set(['$__durable_cell_snap'])
// The runtime's own lowering of the flag (module/core.js), and the tag of the
// local a growth site keeps the heap's top in (emit/dispatch.js, same tag).
// A kernel whose store through a global lends a value for a time the runtime
// ends itself: the JSON writer's stack of open containers (module/json.js),
// pushed by `__json_enter` and popped by `__json_leave` within one call.
const LENDS = new Set(['$__json_enter'])
const LOWERS = new Set(['$__esc_at', '$__esc_val', '$__esc_elem', '$__esc_cell', '$__esc_root', '$__esc_put', '$__esc_put_elem'])
// The log of what the escapes wrote into and the walk from it as a frame
// returns (module/core/reach.js): kernels of the protocol itself, whose
// stores go into the log and into scratch above the heap.
const REACH = /^\$__(root|root_reset|root_drop|survive|reach_\w+|gc_\w+|compact|loop_\w+)$/
const SURVIVE = '$__survive', ROOTN = '$__rootn', ROOTS = '$__roots', ROOT_RESET = '$__root_reset', ROOT_DROP = '$__root_drop'
// The lowest the flag stood at since the outermost reading frame was entered:
// a handler's flag (compile/emit/statements.js).
const ESC_LOW = '$__esc_low'
// The lowest flag the releases of a loop took over (module/core/reach.js `__loop_give`).
const ESC_HELD = '$__esc_held'
// Below it a receiver is logged too while a loop that gives memory back is open (module/core/reach.js `__loop_open`).
const IBASE = '$__ibase'
// What asks of a stored value whether a running call made it: no lowering itself.
const ASKS = '$__esc_new'
/** A phase checkpoint's read of the flag (module/core.js, scripts/self.js checkpointPhase): the frame that calls it is a reader. */
const PARK_SAFE = '$__park_safe'
/** An array's growth, and the move of its dynamic properties it calls (module/array.js relocateWat, maybeDynMoveIR). */
const GROWTH = /^\$__arr_grow/, MOVES_PROPS = '$__dyn_move'
/** A loop's state as it runs (module/core/reach.js, emit/control-flow.js loopState): the call past its due, whose second
 *  argument says what the loop does (layout.js LOOP), and the calls that close it. An open loop that releases its rounds or
 *  compacts from the log reads the flag, whatever frame is around it: what its function reaches keeps its lowerings,
 *  and the kernels their writes of the flag. */
const LOOP_DUE = '$__loop_due', LOOP_CLOSE = '$__loop_close', LOOP_UNWIND = '$__loop_unwind'
const LOOP_CALLS = new Set([LOOP_DUE, LOOP_CLOSE, LOOP_UNWIND])
/** The checkpoint's other helpers before its verdict, and the heap's marks: they read and set the protocol's globals, no escape. */
const PARK_CALLS = /^\$__(park_(mark|enter|low_enter|base_enter|worth|end)|durable_state|heap_since|heap_mark|heap_large|esc_get)$/
// What asks of a frame's result whether the frame made it (module/core.js).
const MADE = '$__made'
// The protocol's cold paths, out of line: a conditional frame's release and the outermost frame's entry.
const GIVE = '$__frame_give', OUTER = '$__frame_outer', LATE = '$__frame_late'
const ESC_MARK = 'esch'
// jz's interop imports that hand the host nothing it could keep: they read.
const EXT_READS = new Set(['$__ext_get', '$__ext_method', '$__ext_has', '$__ext_has_iterator', '$__ext_enum', '$__ext_json', '$__ext_json_omits'])

/** @param rewindable  Map `$name` → result type of the functions whose records allow a rewind,
 *                    a list of types where the function has several results
 *  @param asked       Set of `$name`: those of them whose result may be a heap value
 *  @param unsafe      Set of `$name`: functions every call of which escapes with no address
 *  @param keeps       Map `$name` → reason: functions whose own frame never restores, a caller's may
 *  @param entry       Set of `$name`: functions with an escape at no instruction: the flag goes to zero at entry
 *  @param exported    Set of `$name`: the functions a host calls
 *  @param exportInner Map export name → `$name`: the functions whose calls the host releases
 *                    (link/sections.js `jz:release`), reading the flag of a conditional one
 *  @param heapAddr    the heap pointer's memory address under shared memory, null when it is the `$__heap` global
 *  @param report      optional (name, reason) => void: why a candidate in `rewindable` was not rewound
 *  @param adviseLoop  optional (name, loc) => void: a loop of the program's whose rounds leave what they make, nothing holding
 *                    it and nothing of the loop's own giving it back, by its function and its place in the source
 *  @param scalarGlobals Set of `$name`: module bindings that never hold a heap value
 *  @param closureTargets Map `$name` → Set of `$closure`: the closures a function's resolved calls may run
 *  @param closureNames Set of `$name`: every closure body the module emitted
 *  @param conditional Map `$name` → reason: functions the census found to run code lowering the flag
 *  @param censused   Set of `$name`: the functions and closures the frame census walked; a
 *                    write there to a module binding (`userGlobals`) is the census's to judge:
 *                    a heap value it flagged as a site, anything else keeps nothing fresh
 *  @param keepsNothing Set of `$name`: imports that keep nothing they are handed and call no export
 *  @param optimize   the resolved optimize config: `arenaRewind: false` proves the functions without rewriting
 *                    them (the returned set only); `rewindGuard: false` (the size tier) leaves out the comparison before a release
 *                    and the late entry (`placed`)
 *  @returns `releasable` (the rewindable functions whose frames keep nothing, allocating or
 *    not), `rewound` (those rewritten), and per function whether it allocates and why not */
export function arenaRewind(root, { rewindable, numberResult = NO_NAMES, asked = NO_NAMES, heapAddr, unsafe = NO_NAMES, keeps = NO_NAMES, entry = NO_NAMES, exported = NO_NAMES, exportInner = null, report = null, scalarGlobals = NO_NAMES, closureTargets = null, closureNames = NO_NAMES, conditional = NO_NAMES, censused = NO_NAMES, userGlobals = NO_NAMES, keepsNothing = NO_NAMES, adviseLoop = null, optimize = null, phase = run => run() }) {
  const releasable = new Set(), rewound = new Set(), flagged = new Set()
  const rewrite = optimize?.arenaRewind !== false
  // The conditional functions whose flag something reads: the frames rewound
  // here, and those the host releases by it.
  const readers = new Set(), hosted = new Set(exportInner?.values())
  // A write the rewind cannot strand: the heap's own globals and caches, and a
  // module binding that never holds a heap value (a counter, a clock).
  const strandsNothing = (name) => heapScratch(name) || scalarGlobals.has(name)
  const FUNC = intern('func'), CALL = intern('call'), RETURN = intern('return'), RETURN_CALL = intern('return_call'), IMPORT = intern('import'), GLOBAL = intern('global'), MUT = intern('mut')
  const GLOBAL_SET = intern('global.set'), GLOBAL_GET = intern('global.get'), CALL_INDIRECT = intern('call_indirect'), CALL_REF = intern('call_ref')
  // Whether a handler of the module takes the lowest flag for its own: the frames hand theirs over then.
  let folds = false
  // A tail call is a call: what its callee runs reaches whoever called the
  // function, as what the function runs itself does.
  const RETURN_CALL_INDIRECT = intern('return_call_indirect'), RETURN_CALL_REF = intern('return_call_ref')
  const TAILS = new Set([RETURN_CALL, RETURN_CALL_INDIRECT, RETURN_CALL_REF])
  const callsDirect = (op) => op === CALL || op === RETURN_CALL
  const callsTable = (op) => op === CALL_INDIRECT || op === RETURN_CALL_INDIRECT
  const callsRef = (op) => op === CALL_REF || op === RETURN_CALL_REF
  const LOCAL = intern('local'), LOCAL_SET = intern('local.set'), LOCAL_GET = intern('local.get'), LOCAL_TEE = intern('local.tee'), BLOCK = intern('block'), RESULT = intern('result'), DROP = intern('drop')
  const UNREACHABLE = intern('unreachable')
  // `(call $f)` followed by `unreachable`, bare or dropped, or a runtime throw helper.
  const neverReturns = (callee, id) => {
    if (callee.startsWith('$__throw')) return true
    const n = T.next[id]
    if (n === NONE) return false
    return T.op[n] === UNREACHABLE || (T.op[n] === DROP && T.a[n] !== NONE && T.op[T.a[n]] === UNREACHABLE)
  }
  const IF = intern('if'), THEN = intern('then'), ELSE = intern('else')
  const SEQUENCE = new Set([FUNC, BLOCK, intern('loop'), THEN, ELSE, intern('try_table')])
  const decl = new Set(DECLS.map(intern))
  // The header: declarations, and the comment atoms a template carries between them.
  const isHeader = (c) => T.op[c] < 0 || decl.has(T.op[c])
  const bodyStart = (f) => { let c = T.next[T.a[f]]; while (c !== NONE && isHeader(c)) c = T.next[c]; return c }
  const eachBody = (f, fn) => { for (let c = bodyStart(f); c !== NONE; c = T.next[c]) walk(c, fn) }
  const opText = (id) => T.syms[T.op[id]]
  // A write of the flag that lowers nothing: the flag cleared, or put back to the
  // lowest a loop took over from it (module/core/reach.js `__loop_close`),
  // no lower than the loop's own escapes, flagged where they run, made it.
  // (`-1` a number where the emitter built it, an atom where WAT text did: the runtime's kernels)
  const constOf = (v) => v === NONE || opText(v) !== 'i32.const' || T.a[v] === NONE ? null : T.op[T.a[v]] === OP_NUM ? T.imm[T.a[v]] : +text(T.a[v])
  const allOnes = (v) => constOf(v) === -1
  // What the loop of a call past its due does (layout.js LOOP). At the size tier one that only releases takes the walk
  // for no scope of its own (two kilobytes): it gives back where a frame that reads the flag is around it, and elsewhere
  // keeps what it made and loses its state (`unstate`).
  const doesAt = (id) => constOf(T.next[T.next[T.a[id]]]), idles = optimize?.rewindGuard === false
  const clearsFlag = (id) => {
    const v = T.next[T.a[id]]
    return v !== NONE && (allOnes(v) || opText(v) === 'global.get' && text(T.a[v]) === ESC_HELD)
  }
  // A handler taking the lowest flag for its own (emit/statements.js flagCaught): what it hands on an
  // escape lowered where it ran, so a frame reads it, and a loop whose rounds run no escape owes it nothing.
  const takesLow = (id) => { const v = T.next[T.a[id]]; return v !== NONE && opText(v) === 'global.get' && text(T.a[v]) === ESC_LOW }

  // Imports: callees the module declares but does not define. Immutable
  // globals: pooled constants, values rather than tables.
  const imports = new Set(), constants = new Set(HEAP_GLOBALS), table = new Set(), globals = new Set()
  const ELEM = intern('elem')
  for (let c = T.a[root]; c !== NONE; c = T.next[c]) {
    if (T.op[c] === ELEM) { for (let d = T.a[c]; d !== NONE; d = T.next[d]) { const n = text(d); if (n !== null && n.startsWith('$')) table.add(n) } }
    if (T.op[c] === IMPORT) { for (let d = T.a[c]; d !== NONE; d = T.next[d]) if (T.op[d] === FUNC) { const n = text(T.a[d]); if (n !== null) imports.add(n) } }
    else if (T.op[c] === GLOBAL) { let mut = false; for (let d = T.a[c]; d !== NONE; d = T.next[d]) if (T.op[d] === MUT) mut = true; const n = text(T.a[c]); if (n !== null) { globals.add(n); if (!mut) constants.add(n) } }
  }

  // A store: any instruction that writes memory or a table.
  const isStore = (id) => { const s = opText(id); return s != null && (/\.store(8|16|32|64)?(_lane)?$/.test(s) || /\.atomic\.rmw/.test(s) || s === 'memory.copy' || s === 'memory.fill' || s === 'memory.init' || (s.startsWith('table.') && s !== 'table.get' && s !== 'table.size')) }
  // Whether an expression's value may derive from a module-wide table: a
  // global other than the heap pointers, a local such a value reached, or
  // the result of a callee whose returned value may (`tableResults`, below).
  // What the allocator returns is fresh whatever sized it (a count read off a
  // table is no address in one).
  const ALLOCATES = new Set(['$__alloc', '$__alloc_hdr', '$__alloc_hdr_n'])
  // Growth returns its receiver or fresh storage; its capacity is no address. So does a table's
  // upsert (module/collection/upsert.js genUpsertGrow): the table it was handed, or the larger one
  // it made; its key and value are no address of its result (a record turned dictionary,
  // `__rec_hash`, took its keys off the module's table of names, and its store into the
  // dictionary it made read as one into that table, the flag at zero).
  const GROWS = new Set(['$__arr_grow', '$__arr_grow_known', '$__hash_set_local', '$__ihash_set_local', '$__hash_set'])
  // The JSON writer's output buffer and cycle stack: allocated afresh by the
  // call that writes them (module/json.js `__stringify`), so a store into
  // them is a store into the call's own memory, and nothing reads them after
  // the call. A global that names scratch of one call derives no table.
  const CALL_SCRATCH = new Set(['$__jbuf', '$__jstack'])
  const reaches = (id, tainted) => {
    if (id === NONE) return true   // an operand left on the stack (flat WAT): unknown, so tainted
    let hit = false
    walk(id, (n) => {
      if (hit) return false
      const s = opText(n)
      if (s === 'global.get') { if (!constants.has(text(T.a[n])) && !CALL_SCRATCH.has(text(T.a[n]))) hit = true }
      else if (s === 'local.get') { if (tainted.has(text(T.a[n]))) hit = true }
      else if (s === 'call') {
        const c = text(T.a[n])
        if (ALLOCATES.has(c)) return false
        if (GROWS.has(c)) { hit = reaches(T.next[T.a[n]], tainted); return false }
        if (!ARENA_SAFE.includes(c) && (!defined.has(c) || tableResults.has(c))) hit = true
      }
      else if (s === 'call_indirect' || s === 'call_ref') hit = true
    })
    return hit
  }
  // Whether an address lies in a module-wide table: its base derives from
  // one. An offset added to a base is no base: a constant, a scaled index (a
  // slot number read off a schema table addresses the receiver it indexes).
  // Two plain operands do not say which is the base: either may be.
  const SCALES = new Set(['i32.shl', 'i32.mul', 'i32.const'])
  const inTable = (id, tainted) => {
    if (id === NONE) return true
    const s = opText(id)
    if (s === 'local.tee') return inTable(T.next[T.a[id]], tainted)
    if (s === 'i32.add' || s === 'i32.sub') {
      const a = T.a[id], b = a === NONE ? NONE : T.next[a]
      if (a === NONE || b === NONE) return true
      if (s === 'i32.sub' || SCALES.has(opText(b))) return inTable(a, tainted)
      if (SCALES.has(opText(a))) return inTable(b, tainted)
      return inTable(a, tainted) || inTable(b, tainted)
    }
    return reaches(id, tainted)
  }
  // The locals a table-derived value reaches, to a fixpoint over the body.
  const taintedLocals = (f) => {
    const tainted = new Set()
    for (let changed = true; changed;) {
      changed = false
      eachBody(f, (id) => {
        const s = opText(id)
        if ((s === 'local.set' || s === 'local.tee') && !tainted.has(text(T.a[id])) && inTable(T.next[T.a[id]], tainted)) { tainted.add(text(T.a[id])); changed = true }
      })
    }
    return tainted
  }
  // Functions whose returned value may derive from a table: a `return`
  // operand or the fall-through value reaches one. A function the module
  // does not define (an import) may return anything. A fixpoint over the
  // module, since a callee's result feeds its caller's locals: a function is
  // asked again only when a callee it calls joins the set (the set only
  // grows, so the order of the asking does not change the fixpoint).
  const defined = new Set(), tableResults = new Set(), returnsOf = new Map(), callersOf = new Map()
  phase(() => { for (let f = T.a[root]; f !== NONE; f = T.next[f]) {
    if (T.op[f] !== FUNC) continue
    const name = text(T.a[f])
    if (name === null) continue
    defined.add(name)
    let hasResult = false
    for (let c = T.next[T.a[f]]; c !== NONE && isHeader(c); c = T.next[c]) if (T.op[c] === RESULT) hasResult = true
    if (!hasResult) continue
    let last = NONE
    for (let c = T.a[f]; c !== NONE; c = T.next[c]) if (T.op[c] >= 0 && !isHeader(c)) last = c
    const values = []
    if (last !== NONE) values.push(last)
    eachBody(f, (id) => {
      if (T.op[id] === RETURN && T.a[id] !== NONE) values.push(T.a[id])
      else if (T.op[id] === CALL) {
        const callee = text(T.a[id])
        if (callee === null) return
        const callers = callersOf.get(callee)
        if (!callers) callersOf.set(callee, [name])
        else if (callers[callers.length - 1] !== name) callers.push(name)
      }
    })
    returnsOf.set(name, { f, values })
  }
  const queue = [...returnsOf.keys()], queued = new Set(queue)
  for (let i = 0; i < queue.length; i++) {
    const name = queue[i], { f, values } = returnsOf.get(name)
    queued.delete(name)
    const tainted = taintedLocals(f)
    if (!values.some(v => reaches(v, tainted))) continue
    tableResults.add(name)
    for (const caller of callersOf.get(name) ?? []) if (!tableResults.has(caller) && !queued.has(caller)) { queued.add(caller); queue.push(caller) }
  } })
  // Whether every value `f` returns is storage it allocated: an allocator's
  // address boxed, growth of such storage (its receiver or fresh storage), or
  // a local every assignment of which is one. A local's assignments are
  // assumed made while they are being proven (a loop carrying the value).
  const resultMade = (f) => {
    const defs = new Map()
    eachBody(f, (id) => {
      const s = opText(id)
      if (s === 'local.set' || s === 'local.tee') { const n = text(T.a[id]); (defs.get(n) ?? defs.set(n, []).get(n)).push(T.next[T.a[id]]) }
    })
    const proving = new Set()
    const lastOf = (id) => { let l = NONE; for (let c = T.a[id]; c !== NONE; c = T.next[c]) if (T.op[c] >= 0 && T.op[c] !== RESULT) l = c; return l }
    const made = (id) => {
      if (id === NONE) return false
      const s = opText(id), a = T.a[id]
      if (s === 'call') {
        const c = text(a), args = T.next[a]
        if (ALLOCATES.has(c)) return true
        if (c === '$__mkptr') { let x = args; for (let i = 0; i < 2 && x !== NONE; i++) x = T.next[x]; return made(x) }
        return GROWS.has(c) && made(args)
      }
      if (s === 'local.get') {
        const n = text(a), ds = defs.get(n)
        if (!ds) return false
        if (proving.has(n)) return true
        proving.add(n)
        const all = ds.every(made)
        proving.delete(n)
        return all
      }
      if (s === 'local.tee') return made(T.next[a])
      if (s === 'block') return made(lastOf(id))
      if (s === 'if') {
        let arms = 0
        for (let c = a; c !== NONE; c = T.next[c]) if (T.op[c] === THEN || T.op[c] === ELSE) { if (!made(lastOf(c))) return false; arms++ }
        return arms === 2
      }
      if (s === 'select') return made(a) && made(T.next[a])
      return false
    }
    let last = NONE
    for (let c = T.a[f]; c !== NONE; c = T.next[c]) if (T.op[c] >= 0 && !isHeader(c)) last = c
    const values = []
    if (last !== NONE && T.op[last] !== RETURN) values.push(last)
    eachBody(f, (id) => { if (T.op[id] === RETURN) values.push(T.a[id]) })
    return values.length > 0 && values.every(made)
  }

  // The stores of a runtime kernel through an address a global reaches: it
  // files a value into a module-wide table (a property cache, a pool), where
  // it outlives every frame. Stores through parameters are the caller's
  // business (the census counts the operation that called the kernel);
  // stores into its own allocations are fresh memory.
  const storesOutside = (f) => {
    const tainted = taintedLocals(f), stores = []
    eachBody(f, (id) => {
      if (!isStore(id)) return
      const s = opText(id)
      // the address is the first operand that is an instruction (a memarg is an atom)
      let addr = T.a[id]
      while (addr !== NONE && T.op[addr] < 0) addr = T.next[addr]
      if (s.startsWith('table.') || addr === NONE || inTable(addr, tainted)) stores.push(id)
    })
    return stores
  }

  // Effects per named function, then the fixpoints over the call graph.
  const info = new Map()
  const vetoRec = (rec, why) => { rec.tapeUnsafe = true; rec.tapeWhy ??= why; if (!rec.unsafe) { rec.unsafe = true; rec.why = why } }
  // An instruction that may leave the sequence it stands in: what follows may
  // not run. A return does; a branch does where its label stands outside the
  // instruction (a loop branching to its own head stays). A throw or a trap
  // never reaches the frame's return, where the verdict is read: a throw a
  // handler takes costs at most the memory of the frame it left.
  const EXITS = new Set(['return', 'return_call', 'return_call_indirect'].map(intern))
  const BRANCHES = new Set(['br', 'br_if', 'br_table', 'br_on_null', 'br_on_non_null', 'br_on_cast', 'br_on_cast_fail', 'catch', 'catch_ref', 'catch_all', 'catch_all_ref'].map(intern))
  const TAGGED = new Set(['catch', 'catch_ref'].map(intern))
  const LABELED = new Set(['block', 'loop', 'if', 'try_table', 'try'].map(intern))
  const left = new Map()
  const leaves = (id) => {
    let hit = left.get(id)
    if (hit !== undefined) return hit
    const scope = []
    const out = (n) => {
      const op = T.op[n]
      if (op < 0) return false
      if (EXITS.has(op)) return true
      if (BRANCHES.has(op)) for (let c = TAGGED.has(op) ? T.next[T.a[n]] : T.a[n]; c !== NONE && T.op[c] < 0; c = T.next[c]) {
        const label = text(c), depth = label === null ? T.imm[c] : /^\d+$/.test(label) ? +label : -1
        if (depth < 0 ? !scope.includes(label) : depth >= scope.length) return true
      }
      const labeled = LABELED.has(op)
      if (labeled) scope.push(text(T.a[n]))
      let leaving = false
      for (let c = T.a[n]; c !== NONE && !leaving; c = T.next[c]) leaving = out(c)
      if (labeled) scope.pop()
      return leaving
    }
    hit = out(id)
    left.set(id, hit)
    return hit
  }
  // The parent of every node of a function asked about, filled once per
  // function into one column over the tape (-2 for a node of no function
  // asked about): a Map per function held most of the module's nodes for the
  // whole pass.
  let up = null
  // Whether an instruction of `rec`'s function may not run on a call: it sits
  // in an `if` arm, or past an instruction that may leave.
  const guarded = (rec, id) => {
    if (up === null) up = new Int32Array(T.n).fill(-2)
    if (!rec.up) { rec.up = true; eachBody(rec.f, (n, p) => { if (n < up.length) up[n] = p }) }
    for (let n = id; ;) {
      const p = n < up.length ? up[n] : -2
      if (p === -2) return false
      for (let c = p === NONE ? bodyStart(rec.f) : T.a[p]; c !== n && c !== NONE; c = T.next[c]) if (leaves(c)) return true
      if (p === NONE) return false
      if (T.op[p] === THEN || T.op[p] === ELSE) return true
      n = p
    }
  }
  // An escape at one instruction: the flag goes to zero there when it runs;
  // where every call runs it, no call of the function restores.
  const escapeAt = (rec, id, why) => {
    rec.flagAt.push(id); rec.flagWhy ??= why
    if (rec.censused) rec.ownFlag = true
    if (!guarded(rec, id)) vetoRec(rec, why)
  }
  phase(() => { for (let f = T.a[root]; f !== NONE; f = T.next[f]) {
    if (T.op[f] !== FUNC) continue
    const name = text(T.a[f])
    if (name === null) continue
    const verdict = unsafe.has(name)
    const rec = { unsafe: verdict, why: verdict ? 'escape' : null, keeps: keeps.has(name), entry: entry.has(name), tapeUnsafe: false, tapeWhy: null, calls: new Set(), every: new Map(),
      allocs: false, allocCalls: new Set(), indirect: false, refs: false, lowers: false, sinks: false, f, up: false, censused: censused.has(name), flagAt: [], flagWhy: null, indirectAt: [], ownFlag: false }
    eachBody(f, (id) => {
      const op = T.op[id]
      if (op === GLOBAL_GET && text(T.a[id]) === ESC_LOW) folds = true
      if (op === GLOBAL_SET) {
        const g = text(T.a[id])
        // the emitter's own lowering (a census site, a catch handler)
        if (g === '$__esc') { if (!clearsFlag(id)) { rec.lowers = true; if (!takesLow(id)) rec.sinks = true; if (rec.censused) rec.ownFlag = true } }
        else if (ENUMC.test(g)) rec.enumc = true
        else if (!strandsNothing(g) && !(censused.has(name) && userGlobals.has(g?.slice(1)))) escapeAt(rec, id, 'global.set ' + g)
      }
      else if (callsTable(op)) { rec.indirect = true; rec.indirectAt.push(id) }
      else if (callsRef(op)) { rec.refs = true; escapeAt(rec, id, opText(id)) }
      else if (callsDirect(op)) {
        const callee = text(T.a[id])
        if (callee === '$__alloc' || callee === '$__alloc_hdr' || callee === '$__alloc_hdr_n') rec.allocs = true
        if (LOWERS.has(callee)) { if (!LOWERS.has(name)) { rec.lowers = rec.sinks = true; if (rec.censused) rec.ownFlag = true } return }
        if (LOOP_CALLS.has(callee)) {
          if (callee === LOOP_DUE) { const does = doesAt(id); if (does & (DOES.RELEASES | DOES.LOGS)) { if (idles && !(does & DOES.COMPACTS)) rec.eases = true; else rec.reader = true } }
          rec.calls.add(callee)
          return
        }
        // (the kernels of it call one another, and their writes of the flag stay where a reader calls them)
        if (name.startsWith('$__loop_') && callee.startsWith('$__loop_')) { rec.calls.add(callee); return }
        if (callee !== null && REACH.test(callee)) return
        // the checkpoint's helpers write the flag: reached from their caller, a reader, so their writes stay
        if (callee === PARK_SAFE || PARK_CALLS.test(callee)) { if (callee === PARK_SAFE) rec.reader = true; rec.calls.add(callee); return }
        if (callee === null || callee === ASKS || callee === MADE || ARENA_SAFE.includes(callee) || CENSUS_SITED.test(callee)) return
        // jz's own interop imports (`$__ext_*`, interop.js) that read hand the
        // host nothing; one that calls the host or sets a property of its
        // object hands it values it may keep (a typed array is a view of the
        // module's memory, a closure its environment). The runtime's other
        // imports keep nothing but a callback they schedule (`keepsNothing`,
        // bridge.js hostImport). A function the user imports may keep
        // whatever it is handed, and handed nothing it may call an export
        // back, whose allocations the module keeps.
        if (imports.has(callee)) { if (!EXT_READS.has(callee) && !keepsNothing.has(callee)) escapeAt(rec, id, 'calls ' + hostName(callee.slice(1)) + ", the host's"); return }
        rec.calls.add(callee)
        // A call that never returns (a throw helper, or one the code marks
        // unreachable after) allocates only on a path that leaves the frame
        // by an exception: the epilogue a rewind adds never runs there. Its
        // escapes still reach whoever catches it (`calls`).
        if (!neverReturns(callee, id) && !ROUND_ALLOCS.has(callee)) rec.allocCalls.add(callee)
      }
    })
    // (a runtime kernel: an imported module's function is named `$__<module>$<name>` too, and the
    // census sited its stores, as a store of `uleb`'s byte into its buffer, which zeroed the flag)
    if (name.startsWith('$__') && !rec.censused && !CENSUS_SITED.test(name) && name !== LOG_LOWERS && !LOWERS.has(name) && !LENDS.has(name) && !REACH.test(name)) for (const id of storesOutside(f)) escapeAt(rec, id, 'stores outside')
    info.set(name, rec)
  } })
  // A module with no heap pointer and no call of the allocator allocates
  // nothing: there is nothing to restore and no flag to read, and the checks
  // its sites carry go (a program whose objects all became scalars keeps the
  // sites the census found in its source).
  let heapless = heapAddr == null && !globals.has('$__heap')
  if (heapless) for (const rec of info.values()) if (rec.allocs) { heapless = false; break }
  // Whether `rec` calls `callee` on every call of its own: some call of it
  // stands behind no branch and no earlier return.
  const callsEvery = (rec, callee) => {
    let every = rec.every.get(callee)
    if (every === undefined) {
      every = false
      eachBody(rec.f, (id) => { if (every) return false; if (callsDirect(T.op[id]) && text(T.a[id]) === callee && !guarded(rec, id)) every = true })
      rec.every.set(callee, every)
    }
    return every
  }
  // An indirect call whose closures the census resolved calls them, and what
  // the table holds besides closures (a function held as a value, a method).
  // A table holding a function the module does not define hands a host what
  // the call passes: the call itself is flagged.
  const beyondClosures = [...table].filter(n => !closureNames.has(n))
  const foreign = [...table].find(n => !info.has(n))
  for (const [name, rec] of info) {
    if (!rec.indirect) continue
    const targets = closureTargets?.get(name)
    if (targets && [...beyondClosures, ...targets].every(t => info.has(t))) { rec.resolved = true; rec.targets = [...beyondClosures, ...targets] }
    else if (foreign !== undefined) for (const id of rec.indirectAt) escapeAt(rec, id, `call_indirect: ${foreign} is not defined here`)
  }
  // A function escapes on every call when it does itself or calls, on every
  // call, one that does: a fixpoint over the direct calls. The tape's own
  // verdicts are kept apart (`tapeUnsafe`), for a loop inside a function the
  // census ruled out.
  phase(() => { for (let changed = true; changed;) {
    changed = false
    for (const [, rec] of info) {
      if (rec.unsafe && rec.tapeUnsafe) continue
      for (const c of rec.calls) {
        const g = info.get(c)
        if (!g || !(g.unsafe || g.tapeUnsafe) || !callsEvery(rec, c)) continue
        if (g.unsafe && !rec.unsafe) { rec.unsafe = true; rec.why = 'calls ' + c + ': ' + g.why; changed = true }
        if (g.tapeUnsafe && !rec.tapeUnsafe) { rec.tapeUnsafe = true; rec.tapeWhy = 'calls ' + c + ': ' + g.tapeWhy; changed = true }
      }
    }
  } })
  // Code a function may reach lowers the flag: its own instructions, a callee's,
  // a closure's its resolved calls run, or any function's the table holds.
  // `ownFlag`: for a reason found in censused code.
  const reason = (rec) => rec.flagWhy ?? (rec.unsafe ? rec.why : null) ?? (rec.keeps ? keeps.get?.(text(T.a[rec.f])) : null) ?? 'an escape'
  for (const [, rec] of info) if (rec.lowers || rec.flagAt.length || rec.unsafe || rec.keeps || rec.entry) { rec.tapeFlag = true; rec.tapeFlagWhy = reason(rec) }
  phase(() => { for (let changed = true; changed;) {
    changed = false
    const tableFlag = [...table].find(n => info.get(n)?.tapeFlag), tableOwn = [...table].some(n => info.get(n)?.ownFlag)
    const tableEnumc = [...table].some(n => info.get(n)?.enumc)
    for (const [, rec] of info) {
      const viaTable = rec.indirect && !rec.resolved, reached = rec.resolved ? [...rec.calls, ...rec.targets] : [...rec.calls]
      if (!rec.ownFlag && (reached.some(c => info.get(c)?.ownFlag) || viaTable && tableOwn)) { rec.ownFlag = true; changed = true }
      // a frame that reaches a fill of an enumeration cache frees what the cache names as it restores: it moves the epoch too
      if (!rec.enumc && (reached.some(c => info.get(c)?.enumc) || viaTable && tableEnumc)) { rec.enumc = true; changed = true }
      if (rec.tapeFlag) continue
      let via = reached.find(c => info.get(c)?.tapeFlag)
      if (via === undefined && viaTable && tableFlag !== undefined) via = tableFlag
      if (via !== undefined) { rec.tapeFlag = true; rec.tapeFlagWhy = 'calls ' + via + ': ' + info.get(via).tapeFlagWhy; changed = true }
    }
  } })
  // The flag as a loop's iterations ask it. A loop that restores at each iteration reads no flag: nothing
  // it runs may lower one. An array's growth moves the array's dynamic properties (module/array.js
  // maybeDynMoveIR, `__dyn_move`), a write of the module's table of them, where the array has an entry
  // there: an array older than the loop, whose growth the census counts an escape of the iteration (no
  // rewind is asked for), or one a kernel that writes the table filed there in the same iteration (`o[k] =
  // v` on it, a shift of one with properties: each a reason of its own here). An array an iteration made
  // and nothing else touched has none, so its growth's call of the move writes nothing: no reason against
  // the iterations of a loop that has no other. The frames and the releases that read the flag read the
  // move's lowering as before.
  for (const [, rec] of info) rec.loopFlag = rec.sinks || rec.flagAt.length > 0 || rec.unsafe || rec.keeps || rec.entry
  phase(() => { for (let changed = true; changed;) {
    changed = false
    for (const [name, rec] of info) {
      if (rec.loopFlag || !rec.tapeFlag) continue
      const grows = GROWTH.test(name)
      const viaTable = rec.indirect && !rec.resolved, reached = rec.resolved ? [...rec.calls, ...rec.targets] : [...rec.calls]
      if (viaTable || reached.some(c => !(grows && c === MOVES_PROPS) && info.get(c)?.loopFlag)) { rec.loopFlag = true; changed = true }
    }
  } })
  // Whether what `from` runs may run `name` again: by a call, a tail call, a
  // closure a resolved call runs, or the table. A search from every tail call's
  // callee over the whole call graph ran the compiler's own link a third of its
  // time (12k functions); the graph's strong components are taken once instead,
  // with each component's reach of a function whose reference escapes, which
  // may run anything. The callee of a tail call runs its caller again exactly
  // when the two share a component (the caller calls the callee) or the callee
  // reaches such a function; a callee its caller's census does not call (a
  // runtime helper the census leaves out) takes the search as written.
  // (the table is one node of the graph, its functions its edges: a function that may run any of
  // them reaches it, and every path through it is a path through one of them)
  const TABLE = '\0table'
  const edges = (n) => {
    if (n === TABLE) return [...table]
    const r = info.get(n)
    if (!r) return []
    const out = [...r.calls]
    if (r.refs || r.indirect && !r.resolved) out.push(TABLE)
    else if (r.indirect) out.push(...r.targets)
    return out
  }
  const comp = new Map(), reachesRefs = []   // function → component; component → may run a function whose reference escapes
  phase(() => {
    const index = new Map(), low = new Map(), onStack = new Set(), stack = []
    let next = 0
    const nodes = new Set([...info.keys(), ...table])
    for (const [, r] of info) { for (const c of r.calls) nodes.add(c); if (r.targets) for (const t of r.targets) nodes.add(t) }
    for (const start of nodes) {
      if (index.has(start)) continue
      // Tarjan's components, iteratively: the stack holds a frame per node with its edge list.
      const frames = [{ n: start, es: edges(start), i: 0 }]
      index.set(start, next); low.set(start, next); next++; stack.push(start); onStack.add(start)
      while (frames.length) {
        const fr = frames[frames.length - 1]
        if (fr.i < fr.es.length) {
          const m = fr.es[fr.i++]
          if (!index.has(m)) {
            index.set(m, next); low.set(m, next); next++; stack.push(m); onStack.add(m)
            frames.push({ n: m, es: edges(m), i: 0 })
          } else if (onStack.has(m)) low.set(fr.n, Math.min(low.get(fr.n), index.get(m)))
          continue
        }
        frames.pop()
        if (frames.length) { const up = frames[frames.length - 1].n; low.set(up, Math.min(low.get(up), low.get(fr.n))) }
        if (low.get(fr.n) !== index.get(fr.n)) continue
        // a component complete: every component it reaches is complete already
        const c = reachesRefs.length
        let refs = false
        const members = []
        for (;;) { const m = stack.pop(); onStack.delete(m); comp.set(m, c); members.push(m); if (m === fr.n) break }
        for (const m of members) {
          if (info.get(m)?.refs) refs = true
          for (const e of edges(m)) { const ce = comp.get(e); if (ce !== undefined && ce !== c && reachesRefs[ce]) refs = true }
        }
        reachesRefs.push(refs)
      }
    }
  })
  const searchesAgain = (from, name) => {
    const seen = new Set(), work = [from]
    while (work.length) {
      const n = work.pop()
      if (n === name) return true
      if (seen.has(n)) continue
      seen.add(n)
      const r = info.get(n)
      if (!r) continue
      for (const c of r.calls) work.push(c)
      if (r.refs || r.indirect && !r.resolved) { if (r.refs || table.has(name)) return true; for (const t of table) work.push(t) }
      else if (r.indirect) for (const t of r.targets) work.push(t)
    }
    return false
  }
  const runsAgain = (from, name) => {
    if (from === name) return true
    if (!info.get(name)?.calls.has(from)) return searchesAgain(from, name)
    const cf = comp.get(from)
    return cf !== undefined && (reachesRefs[cf] || cf === comp.get(name))
  }
  // Allocation is transitive: a string concatenation allocates inside its
  // kernel, and an indirect call allocates when a function the table holds does.
  phase(() => { for (let changed = true; changed;) {
    changed = false
    const tableAllocs = [...table].some(n => info.get(n)?.allocs)
    for (const [, rec] of info) {
      if (rec.allocs) continue
      if (rec.indirect && !rec.resolved && tableAllocs) { rec.allocs = true; changed = true; continue }
      for (const c of rec.resolved ? [...rec.allocCalls, ...rec.targets] : rec.allocCalls) if (info.get(c)?.allocs) { rec.allocs = true; changed = true; break }
    }
  } })

  // Per-iteration rewinds (emit/control-flow.js): a `local.set $<mark>lrwN` before a
  // loop and a restore through that local at the top of its body. Kept where the
  // function's own body and callees are tape-safe and the loop allocates, dropped
  // otherwise; the census that placed them proved the iteration's escapes.
  const isMarker = (id) => { const n = text(T.a[id]); return n !== null && n.startsWith('$' + MARK + 'lrw') }
  // A loop's own tape: what its body does and calls decides its rewind, where
  // the function around it may escape elsewhere (a dispatch through a table
  // before the loop) without touching what the iterations free. An iteration
  // restores outright: nothing it runs may lower the flag.
  const tableFlags = foreign !== undefined || [...table].some(t => info.get(t)?.loopFlag)
  const tapeUnsafeIn = (rec, id) => {
    let why = null
    walk(id, (n) => {
      if (why !== null) return false
      const op = T.op[n]
      if (op === GLOBAL_SET) { const g = text(T.a[n]); if (g === '$__esc') { if (!clearsFlag(n) && !takesLow(n)) why = 'lowers the flag' } else if (!strandsNothing(g)) why = 'global.set ' + g }
      else if (callsRef(op)) why = opText(n)
      else if (callsTable(op)) { if (rec.resolved ? rec.targets.some(t => info.get(t).loopFlag) : tableFlags) why = opText(n) }
      else if (callsDirect(op)) {
        const callee = text(T.a[n])
        if (LOWERS.has(callee)) { why = 'lowers the flag'; return }
        if (callee === null || callee === ASKS || callee === MADE || callee === '$__alloc' || callee === '$__alloc_hdr' || callee === '$__alloc_hdr_n' || ARENA_SAFE.includes(callee) || CENSUS_SITED.test(callee)) return
        if (imports.has(callee)) { if (!EXT_READS.has(callee) && !keepsNothing.has(callee)) why = 'calls ' + hostName(callee.slice(1)) + ", the host's"; return }
        const g = info.get(callee)
        if (g === undefined) why = 'calls ' + callee + ' (undefined)'
        else if (g.tapeUnsafe) why = 'calls ' + callee + ': ' + g.tapeWhy
        else if (g.loopFlag) why = 'calls ' + callee + ': ' + g.tapeFlagWhy
      }
    })
    return why
  }
  const inMemory = heapAddr != null
  const heapGet = () => { const g = node(intern(inMemory ? 'i32.load' : 'global.get')); if (inMemory) push(push(g, node(intern('i32.const'))), num(heapAddr)); else push(g, str('$__heap')); return g }
  const heapSet = (value) => {
    const s = node(intern(inMemory ? 'i32.store' : 'global.set'))
    if (inMemory) push(push(s, node(intern('i32.const'))), num(heapAddr)); else push(s, str('$__heap'))
    push(s, value)
    return s
  }
  const local = (name, ty) => { const l = node(LOCAL); push(l, str(name)); push(l, str(ty)); return l }
  const escGet = () => { const g = node(intern('global.get')); push(g, str('$__esc')); return g }
  const escSet = (value) => { const s = node(GLOBAL_SET); push(s, str('$__esc')); push(s, value); return s }
  const localGet = (name) => { const g = node(LOCAL_GET); push(g, str(name)); return g }
  const i32c = (v) => { const c = node(intern('i32.const')); push(c, num(v)); return c }
  // What a restore frees, overwritten first (JZ_DEBUG_POISON): a pointer kept
  // into it reads all ones, no value a program made.
  const poison = (save) => {
    const fill = node(intern('memory.fill')), len = node(intern('i32.sub'))
    push(len, heapGet()); push(len, localGet(save))
    push(fill, localGet(save)); push(fill, i32c(255)); push(fill, len)
    return fill
  }
  const back = (save) => DBG_POISON ? [poison(save), heapSet(localGet(save))] : [heapSet(localGet(save))]
  // A frame or a round that filled an enumeration cache moves the epoch: what the cache names may lie in the
  // memory it gives back. The next round's table stands where the last one's did, and was answered with its keys.
  const epochBump = () => {
    const s = node(GLOBAL_SET); push(s, str('$__enumc_epoch'))
    const add = push(s, node(intern('i32.add'))); const g = push(add, node(intern('global.get'))); push(g, str('$__enumc_epoch')); push(add, i32c(1))
    return s
  }
  // `nodes` where memory was made above the mark `save`.
  const whereMade = (save, nodes) => {
    const above = node(intern('i32.gt_u')); push(above, heapGet()); push(above, localGet(save))
    const iff = node(intern('if')); push(iff, above)
    const then = push(iff, node(intern('then'))); for (const n of nodes) push(then, n)
    return iff
  }
  const ahead = []   // [an iteration's restore, its parent, what goes ahead of it]
  const restoring = new Set()   // the loops, and the blocks of a callback's round, that restore at each round
  // A dictionary literal reuses the table its binding held (module/object.js
  // `__hash_reuse_eph`): in a loop, the one the iteration before made, which a
  // restore frees. The locals such a call reads, each with its type, to start
  // every iteration empty; null where one is no plain local of a number type.
  const REUSES = '$__hash_reuse_eph'
  const carriedIn = (id, types) => {
    const out = new Map()
    let plain = true
    walk(id, (n) => {
      if (!plain) return false
      if (T.op[n] !== CALL || text(T.a[n]) !== REUSES) return
      let got = null, many = false
      walk(T.next[T.a[n]], (m) => { const s = opText(m); if (s === 'local.get') { if (got !== null) many = true; got = text(T.a[m]) } else if (s === 'call' || s === 'global.get' || s?.endsWith('.load')) many = true })
      if (!many && got === null) return   // (a constant: the binding held none)
      const ty = types.get(got)
      if (many || !(ty === 'f64' || ty === 'i64' || ty === 'i32')) plain = false
      else out.set(got, ty)
    })
    return plain ? out : null
  }
  // Whether what a loop runs does what `does` says of a function (a call by the table: of any function it may
  // reach) or `own` of an instruction: whether it allocates, whether it fills an enumeration cache.
  const runs = (rec, id, does, own) => {
    let hit = false
    walk(id, (n) => {
      if (hit) return false
      hit = callsTable(T.op[n]) ? (rec.resolved ? rec.targets : [...table]).some(does) : T.op[n] === CALL ? does(text(T.a[n])) : own(n)
    })
    return hit
  }
  const allocates = (c) => c === '$__alloc' || c === '$__alloc_hdr' || c === '$__alloc_hdr_n' || info.get(c)?.allocs === true
  const lists = (c) => info.get(c)?.enumc === true, fillsList = (n) => T.op[n] === GLOBAL_SET && ENUMC.test(text(T.a[n]))
  phase(() => { if (rewrite) for (let f = T.a[root]; f !== NONE; f = T.next[f]) {
    if (T.op[f] !== FUNC) continue
    const name = text(T.a[f])
    const rec = name === null ? null : info.get(name)
    const saves = [], restores = []
    eachBody(f, (id) => {
      const s = opText(id)
      if (s === 'local.set' && isMarker(id)) saves.push(id)
      else if ((s === 'global.set' || s === 'i32.store') && T.a[id] !== NONE) { const v = T.next[T.a[id]]; if (v !== NONE && opText(v) === 'local.get' && isMarker(v)) restores.push(id) }
    })
    if (!saves.length && !restores.length) continue
    // the parent of every node, for a function with a loop to rewind only
    const parents = new Map()
    eachBody(f, (id) => { for (let c = T.a[id]; c !== NONE; c = T.next[c]) parents.set(c, id) })
    const types = new Map()
    for (let c = T.next[T.a[f]]; c !== NONE && isHeader(c); c = T.next[c]) if (T.op[c] === LOCAL || T.op[c] === intern('param')) { const n = text(T.a[c]); if (n !== null && n.startsWith('$')) types.set(n, text(T.next[T.a[c]])) }
    const bodyChildren = new Set()
    for (let c = bodyStart(f); c !== NONE; c = T.next[c]) bodyChildren.add(c)
    const drop = (id) => { const p = parents.get(id); if (p !== undefined) remove(p, id); else if (bodyChildren.has(id)) remove(f, id) }
    const keepLocals = new Set()
    for (const r of restores) {
      // (the loop it restores at each round, or the block of a callback's round, which holds the save too)
      const saved = (id) => { for (let c = T.a[id]; c !== NONE; c = T.next[c]) if (opText(c) === 'local.set' && text(T.a[c]) === text(T.a[T.next[T.a[r]]])) return true; return false }
      let loopNode = parents.get(r)
      while (loopNode !== undefined && opText(loopNode) !== 'loop' && !saved(loopNode)) loopNode = parents.get(loopNode)
      const tape = rec == null || loopNode === undefined ? null : tapeUnsafeIn(rec, loopNode)
      const carried = rec != null && loopNode !== undefined && tape === null ? carriedIn(loopNode, types) : null
      const keep = rec != null && loopNode !== undefined && tape === null && carried !== null && runs(rec, loopNode, allocates, () => false)
      if (keep) {
        const mark = text(T.a[T.next[T.a[r]]])
        keepLocals.add(mark)
        restoring.add(loopNode)
        // a table the iteration before left in a local is freed with it: the local starts empty
        let at = r
        for (const [name, ty] of carried) { const z = node(intern(ty + '.const')); push(z, num(0)); const set = node(LOCAL_SET); push(set, str(name)); push(set, z); insertAfter(parents.get(r) ?? f, at, set); at = set }
        // and the list an enumeration cache names: the epoch moves
        if (globals.has('$__enumc_epoch') && runs(rec, loopNode, lists, fillsList)) ahead.push([r, parents.get(r) ?? f, optimize?.rewindGuard === false ? epochBump() : whereMade(mark, [epochBump()])])
        if (DBG_POISON) ahead.push([r, parents.get(r) ?? f, poison(mark)])
      }
      else { drop(r); report?.(name, 'loop: ' + (rec == null ? 'no record' : loopNode === undefined ? 'no loop' : tape !== null ? 'tape: ' + tape : carried === null ? 'a table kept from the iteration before' : 'no allocation')) }
    }
    for (const s of saves) if (!keepLocals.has(text(T.a[s]))) drop(s)
  }
  // What goes ahead of an iteration's restore, once every loop's tape is read.
  for (const [r, parent, n] of ahead) {
    let prev = NONE
    for (let c = T.a[parent]; c !== r && c !== NONE; c = T.next[c]) prev = c
    insertAfter(parent, prev, n)
  } })

  // The return of a rewound frame: the heap back, or for a conditional frame
  // back only when no escape wrote below the frame's mark, the lower of the
  // flag and the saved one then standing for the caller.
  // Where an escape did write below the mark, the outermost frame reading the
  // flag (none ran as it was entered: the base it saved is all ones) keeps
  // what the escapes reach and gives back the rest (module/core/reach.js); a
  // frame inside another keeps all, the outer one deciding for both.
  // A call that left nothing above its mark gives back nothing: one
  // comparison spares it the result's question, the flag's test and the
  // epoch. The epoch moves wherever the call left memory above its mark,
  // kept or given back: a cache filled in the call may name it, and what
  // the frame keeps a frame around it, a loop's iteration or the host may
  // give back later, none of which moves it.
  const reach = globals.has(ROOTN) && info.has(SURVIVE) && info.has(ROOT_RESET)
  const outermost = (bsave) => { const t = node(intern('i32.eq')); push(t, localGet(bsave)); push(t, i32c(-1)); return t }
  // A frame whose result may be a heap value (`ask`: the locals its results
  // stand in, and their types) gives back nothing where one names memory
  // above its mark: what it made is the caller's. An address is asked as it
  // is, a tagged value by `__made`.
  const unlessMade = (ask, save, nodes) => {
    if (ask == null) return nodes
    const madeOf = (ret, type) => {
      // The numeric-only fallback accepts ordinary numbers. NaNs (including
      // boxes) keep the frame; asked results use the age test below.
      if (ask.numeric) {
        const boxed = node(intern('f64.ne'))
        push(boxed, localGet(ret)); push(boxed, localGet(ret))
        return boxed
      }
      const made = type === 'i32' ? node(intern('i32.ge_u')) : node(CALL)
      if (type !== 'i32') push(made, str(MADE))
      push(made, localGet(ret)); push(made, localGet(save))
      return made
    }
    let made = madeOf(ask.rets[0], ask.types[0])
    for (let i = 1; i < ask.rets.length; i++) { const any = node(intern('i32.or')); push(any, made); push(any, madeOf(ask.rets[i], ask.types[i])); made = any }
    const iff = node(intern('if')); push(iff, made)
    push(iff, node(intern('then')))
    const not = push(iff, node(intern('else')))
    for (const n of nodes) push(not, n)
    return [iff]
  }
  // The kernels of the protocol's cold paths, out of line (optimize/watr-tail.js
  // OUT_OF_LINE keeps them there): every conditional frame calls them, a call
  // runs them only where memory may go back, or as the outermost frame is
  // entered. Made once, where a frame first needs one, and added to the module
  // as the pass ends.
  const kernels = []
  const heapAt = () => inMemory ? ['i32.load', ['i32.const', heapAddr]] : ['global.get', '$__heap']
  const heapTo = (v) => inMemory ? ['i32.store', ['i32.const', heapAddr], v] : ['global.set', '$__heap', v]
  // `$__frame_give(save, bsave)`: a conditional frame's release, past the
  // result's question. Where no escape wrote below the mark the heap goes back
  // to it; where one did, the outermost frame keeps what the escapes reach and
  // gives back the rest.
  let give = null
  const giveKernel = () => give ??= (kernels.push(['func', GIVE, ['param', '$save', 'i32'], ['param', '$bsave', 'i32'],
    ['if', ['i32.ge_u', ['global.get', '$__esc'], ['local.get', '$save']],
      ['then', ...(DBG_POISON ? [['memory.fill', ['local.get', '$save'], ['i32.const', 255], ['i32.sub', heapAt(), ['local.get', '$save']]]] : []), heapTo(['local.get', '$save'])],
      ...(reach ? [['else', ['if', ['i32.eq', ['local.get', '$bsave'], ['i32.const', -1]], ['then', heapTo(['call', SURVIVE, ['local.get', '$save']])]]]] : [])],
    // the log's entries naming what went back go with it (module/core/reach.js `__root_drop`), where it names or lost one there
    ...(reach && info.has(ROOT_DROP) ? [['if', ['i32.or', ['i32.ge_u', ['global.get', '$__root_hi'], heapAt()], ['i32.gt_u', ['i32.add', ['global.get', '$__root_lost'], ['i32.const', 1]], heapAt()]],
      ['then', ['call', ROOT_DROP, heapAt()]]]] : [])]), GIVE)
  // `$__frame_outer()`: the outermost frame reading the flag starts the log
  // empty and the lowest flag clear, no loop's floor raised.
  let outer = null
  const outerKernel = () => outer ??= (kernels.push(['func', OUTER,
    ...(reach ? [['call', ROOT_RESET]] : []), ...(folds ? [['global.set', ESC_LOW, ['i32.const', -1]]] : []),
    ...(globals.has(IBASE) ? [['global.set', IBASE, ['i32.const', 0]]] : [])]), OUTER)
  // `$__frame_late()`: a conditional frame's entry where it stands in an arm and not at the
  // function's top (`placed`), every such place one call of it: it clears the flag, sets
  // the base as the entry at a top does and yields the mark. The site reads the flag and the
  // base it found ahead of the call: one result, so each of the frame's three locals is set by
  // an operand of its own (watr 5.13.9 removes a dead `local.set` that takes its value from the
  // stack and leaves the value there).
  let late = null
  const lateKernel = () => late ??= (kernels.push(['func', LATE, ['result', 'i32'],
    ['local', '$save', 'i32'], ['local', '$bsave', 'i32'],
    ['local.set', '$save', heapAt()],
    ...(folds ? [['if', ['i32.lt_u', ['global.get', '$__esc'], ['global.get', ESC_LOW]], ['then', ['global.set', ESC_LOW, ['global.get', '$__esc']]]]] : []),
    ['global.set', '$__esc', ['i32.const', -1]],
    ['if', ['i32.lt_u', ['local.get', '$save'], ['local.tee', '$bsave', ['global.get', '$__base']]],
      ['then', ...(reach || folds ? [['if', ['i32.eq', ['local.get', '$bsave'], ['i32.const', -1]], ['then', ['call', outerKernel()]]]] : []),
        ['global.set', '$__base', ['local.get', '$save']]]],
    ['local.get', '$save']]), LATE)
  const restore = (save, esave, bsave, ask = null, bump = false) => {
    let gives
    if (esave == null) gives = unlessMade(ask, save, back(save))
    else {
      const call = node(CALL); push(call, str(giveKernel())); push(call, localGet(save)); push(call, localGet(bsave))
      gives = unlessMade(ask, save, [call])
    }
    const bumped = bump ? [epochBump()] : []
    // a plain restore is one store: no comparison saves anything; the size tier pays none
    gives = optimize?.rewindGuard !== false && (esave != null || ask != null || bump) ? [whereMade(save, [...bumped, ...gives])] : [...gives, ...bumped]
    if (esave == null) return gives
    const lower = node(intern('i32.lt_u')); push(lower, localGet(esave)); push(lower, escGet())
    const join = node(intern('if')); push(join, lower)
    const joined = node(intern('then')); push(joined, escSet(localGet(esave))); push(join, joined)
    return [...gives, join, baseSet(localGet(bsave))]
  }
  // The log starts empty with the outermost frame, and the lowest flag clear.
  const lowSet = (value) => { const s = node(GLOBAL_SET); push(s, str(ESC_LOW)); push(s, value); return s }
  const lowGet = () => { const g = node(intern('global.get')); push(g, str(ESC_LOW)); return g }
  // A frame that clears the flag hands what it held to the lowest: a handler
  // reads there what the frames an exception left did not hand back.
  const handOver = (esave) => {
    const lower = node(intern('i32.lt_u')); push(lower, localGet(esave)); push(lower, lowGet())
    const iff = node(intern('if')); push(iff, lower)
    push(push(iff, node(intern('then'))), lowSet(localGet(esave)))
    return iff
  }
  const baseGet = () => { const g = node(intern('global.get')); push(g, str('$__base')); return g }
  const baseSet = (value) => { const s = node(GLOBAL_SET); push(s, str('$__base')); push(s, value); return s }
  // The mark of the outermost frame reading the flag: this one's where none
  // runs yet (the base all ones, above every mark), and there the log starts
  // empty and the lowest flag clear (`logs`). One comparison of the mark with
  // the base the frame finds decides both: a frame inside another finds the
  // outer one's mark at or below its own and does nothing more.
  const baseEnter = (save, bsave, logs) => {
    const lower = node(intern('i32.lt_u')); push(lower, localGet(save)); push(lower, localTee(bsave, baseGet()))
    const iff = node(intern('if')); push(iff, lower)
    const then = push(iff, node(intern('then')))
    if (logs) {
      const first = push(then, node(intern('if'))); push(first, outermost(bsave))
      const call = push(push(first, node(intern('then'))), node(CALL)); push(call, str(outerKernel()))
    }
    push(then, baseSet(localGet(save)))
    return iff
  }
  const localSet = (name, value) => { const s = node(LOCAL_SET); push(s, str(name)); push(s, value); return s }
  const localTee = (name, value) => { const s = node(LOCAL_TEE); push(s, str(name)); push(s, value); return s }

  // The frames to rewrite, each decided before any is written: where one enters asks which of
  // its callees are frames (`placed`).
  const frames = []
  phase(() => { for (let f = T.a[root]; f !== NONE; f = T.next[f]) {
    if (T.op[f] !== FUNC) continue
    const name = text(T.a[f])
    const resultType = name === null ? undefined : rewindable.get(name)
    if (resultType === undefined) continue
    const types = Array.isArray(resultType) ? resultType : [resultType]
    const rec = info.get(name)
    if (rec == null) continue
    const bump = rec.enumc === true && globals.has('$__enumc_epoch')
    // a tagged result is asked by a kernel the module has to hold
    if (asked.has(name) && types.some(t => t !== 'i32') && !info.has(MADE)) { if (rewrite) report?.(name, 'result: may hold a heap value'); continue }
    if (rec.unsafe) { if (rewrite) report?.(name, rec.why); continue }
    let unsafe = false, flat = false
    const hasAlloc = rec.allocs, tails = []
    eachBody(f, (id) => {
      if (unsafe) return false
      const op = T.op[id]
      // a return whose value is on the stack (flat, or an atom) would leave past the restore:
      // the outermost frame's mark would stay
      if ((op === RETURN && T.a[id] === NONE) || (op < 0 && text(id) === 'return')) flat = true
      if (!TAILS.has(op)) return
      // A tail call leaves before the epilogue. One whose callee never runs the
      // function again can be a plain call: the frame then outlives the callee
      // and restores the heap after it, at the price of one frame. One that
      // may run it again keeps the frame elision a recursion written as a
      // tail call counts on, and the function keeps its heap.
      const callee = op === RETURN_CALL ? text(T.a[id]) : null
      if (callee !== null && !runsAgain(callee, name)) { tails.push(id); return }
      unsafe = true; return false
    })
    // What the frame may reach lowers the flag: it restores by it, where that
    // may free something (its own reason, or a host calling it again and again).
    const cond = rec.tapeFlag === true
    if (cond && !conditional.has(name) && !rec.ownFlag && !exported.has(name)) { if (rewrite) report?.(name, 'escape: ' + rec.tapeFlagWhy); continue }
    if (!unsafe) { releasable.add(name); if (cond) { flagged.add(name); if (hosted.has(name)) readers.add(name) } }
    if (!rewrite) continue
    if (unsafe || flat || !hasAlloc) { report?.(name, unsafe ? 'return_call' : flat ? 'flat return' : 'no allocation'); continue }
    // A result asked by its age that is always storage the frame made gives
    // nothing back on any call: the rewind would only test it.
    if (asked.has(name) && !numberResult.has(name) && types.length === 1 && resultMade(f)) { report?.(name, 'result: always storage the frame made'); continue }
    if (heapless) continue
    rewound.add(name)
    frames.push({ f, name, rec, types, resultType, cond, bump, tails, spares: false })
  } })
  // Where a frame may first make something of its own to give back: an allocator's call, a call
  // of a function that allocates and gives nothing back itself, a call through a table that holds
  // one. A callee that is a frame leaves only what an escape kept, written into memory older
  // than its own mark: in a caller that has made nothing yet that is older than the caller's
  // too, and nothing the caller could free (one asked for its result's age leaves what it made
  // to its caller, and is such a place; one with no place of its own, `placeless` below, makes
  // nothing to leave, but for one that hands back what it made, `handing`).
  // Five kinds of place give the frame nothing worth its carrying, and are none of its own
  // (`spared`):
  // - one whose value the call keeps on every path past it, stored or handed back (`kept`): a
  //   method that links a cell into a list, a maker (a call of it is a place of its caller's);
  // - one on a path that only ends in a throw or a trap (`if (top === null) throw new Error(…)`):
  //   the frame's end is not reached;
  // - the runtime's store into a container (an array, a record, a Map or a Set): what a growth
  //   makes is the container's, which is older than the frame or was made at a place of the
  //   frame's own;
  // - a record of what a store is about to change in a value the module's start made: the log's;
  // - the runtime's read by a key, its conversion to a number and its comparison: a primitive
  //   leaves a key's text at most, an object what its own getter or `valueOf` did.
  const placeless = new Set(), handing = new Set()   // (`handing`: those of them that hand back what they made)
  const leavesMade = (c) => info.get(c)?.allocs === true && (placeless.has(c) ? handing.has(c) : !(rewound.has(c) && !asked.has(c) && !numberResult.has(c)))
  let tableMakes = null
  const makesAt = (rec, id) => {
    const op = T.op[id]
    if (callsTable(op)) return rec.resolved ? rec.targets.some(leavesMade) : (tableMakes ??= [...table].some(leavesMade))
    if (!callsDirect(op)) return false
    const c = text(T.a[id])
    return ALLOCATES.has(c) || (rec.allocCalls.has(c) && !neverReturns(c, id) && leavesMade(c))
  }
  const TRAPS = new Set([UNREACHABLE, intern('throw'), intern('throw_ref')]), TRY_TABLE = intern('try_table'), TRY = intern('try')
  // Whether every path from an instruction ends in a throw or a trap no handler of the function
  // takes: the statements from its own on hold one, and nothing that may leave ahead of it.
  const doomed = (rec, id) => {
    guarded(rec, bodyStart(rec.f))
    let ends = false
    for (let n = id; ;) {
      const p = n < up.length ? up[n] : -2
      if (p === -2) return false
      if (p !== NONE && (T.op[p] === TRY_TABLE || T.op[p] === TRY)) return false
      if (!ends && (p === NONE || SEQUENCE.has(T.op[p]))) for (let c = n; c !== NONE; c = T.next[c]) {
        const op = T.op[c]
        if (op < 0) continue
        if (TRAPS.has(op) || callsDirect(op) && neverReturns(text(T.a[c]), c)) { ends = true; break }
        if (leaves(c)) return false
      }
      if (p === NONE) return ends
      n = p
    }
  }
  const LEAVES_LITTLE = /^\$__((arr|hash|dyn|map|rec)_set\w*|set_add\w*|arr_(prop|room|push\w*|grow\w*)|durable_\w+_snap|dyn_(get|has)\w*|to_(num|prim_num|key)|list_num|cmp)$/
  // Whether what a place makes is kept wherever the call goes on from it: stored in memory, handed
  // to a function that stores it, or the result. Read forward from the place, the locals that hold
  // it told apart from what they held before (one local serves many values); an arm that keeps it
  // decides for its own path alone, and a store past a branch out of its block or loop for none.
  // What is made and kept hangs off something: off storage older than the frame, or off another
  // thing made here, which is a place too. Where every place is kept, nothing the call makes is left
  // to give back.
  const KEPT = 1, BACK = 2, LOST = 3, OPEN = 4, GONE = 5   // stored, handed back, dropped, not known yet, the call's end not reached
  const PASSES = /^(i(32|64)\.(or|and|add|wrap_i64|extend_i32_[us]|reinterpret_f64)|f64\.reinterpret_i64|select)$/
  const HANDS_BACK = /^\$__(mkptr\w*|word_slot|ptr_offset\w*|arr_grow\w*|(hash|map)_set\w*|set_add\w*)$/
  const STORES_ARG = /^\$__((arr|hash|ihash|dyn|map|rec)_set\w*|set_add\w*|arr_push\w*)$/
  const ALLOCATOR = /^\$__alloc(_hdr(_n)?)?(_\d+)*$/   // (the copies of it for one kind and size among them)
  const PARAM = intern('param')
  const operands = (id) => { const out = []; for (let c = T.a[id]; c !== NONE; c = T.next[c]) if (T.op[c] >= 0 && T.op[c] !== RESULT) out.push(c); return out }
  const lastOf = (id) => { const l = operands(id); return l.length ? l[l.length - 1] : NONE }
  // The reader: `run` a sequence from a statement on, `past` an instruction whose operands were read
  // up to one of them, `holds` whether an expression's value is the thing made or its address.
  const handles = (rec) => { if (rec.handles === undefined) { rec.handles = false; eachBody(rec.f, (id) => { if (T.op[id] === TRY_TABLE || T.op[id] === TRY) rec.handles = true }) } return rec.handles }
  const follower = (rec, seed, held) => {
    const gone = handles(rec) ? LOST : GONE   // (a handler of its own may take the throw: the call goes on)
    let jumps = new Set()   // the labels branched to since the reading began
    const places = []   // the stores that kept it, NONE for a call that did
    const holds = (id) => {
      if (id === NONE || T.op[id] < 0) return false
      if (id === seed) return true
      const op = T.op[id]
      if (op === LOCAL_GET) return held.has(text(T.a[id]))
      if (op === LOCAL_TEE) return holds(T.next[T.a[id]])
      if (op === CALL) return HANDS_BACK.test(text(T.a[id]) ?? '') && operands(id).some(holds)
      if (op === IF) return operands(id).some(c => (T.op[c] === THEN || T.op[c] === ELSE) && holds(lastOf(c)))
      if (op === BLOCK) return holds(lastOf(id))
      return PASSES.test(opText(id)) && operands(id).some(holds)
    }
    const run = (from) => {
      for (let c = from; c !== NONE; c = T.next[c]) { if (T.op[c] < 0) continue; const s = visit(c); if (s !== OPEN) return s }
      return OPEN
    }
    const arms = (parts) => {
      const before = held, after = new Set(), ends = parts.map((c) => { held = new Set(before); const s = run(T.a[c]); if (s === OPEN) for (const n of held) after.add(n); return s })
      if (parts.length < 2) { ends.push(OPEN); for (const n of before) after.add(n) }
      held = after
      return ends.includes(LOST) ? LOST : ends.includes(OPEN) ? OPEN : ends.includes(BACK) ? BACK : ends.includes(KEPT) ? KEPT : GONE
    }
    // a block or a loop read to its end, or to where the thing was kept
    const scope = (id, s) => { const out = (s === KEPT || s === BACK) && jumps.size > 0 ? OPEN : s; jumps.delete(text(T.a[id])); return out }
    // what an instruction does itself, its operands read
    const effect = (id) => {
      const op = T.op[id]
      if (op === LOCAL_SET || op === LOCAL_TEE) { const n = text(T.a[id]); if (holds(T.next[T.a[id]])) held.add(n); else held.delete(n) }
      else if (isStore(id)) { if (holds(lastOf(id))) { places.push(id); return KEPT } }
      else if (callsDirect(op)) {
        const c = text(T.a[id]), args = operands(id)
        if (neverReturns(c, id)) return gone
        if (STORES_ARG.test(c) ? args.slice(1).some(holds) : args.some((a, i) => holds(a) && keepsHanded(c, i))) { places.push(NONE); return KEPT }
        if (op === RETURN_CALL) return LOST
      }
      else if (op === RETURN) return holds(T.a[id]) ? BACK : LOST
      else if (TRAPS.has(op)) return gone
      else if (BRANCHES.has(op)) jumps.add(text(T.a[id]))
      return OPEN
    }
    const visit = (id) => {
      const op = T.op[id]
      if (op === BLOCK || op === LOOP) return scope(id, run(T.a[id]))
      return past(id, NONE)
    }
    const past = (id, read) => {
      const op = T.op[id]
      if (SEQUENCE.has(op)) { const s = run(read === NONE ? T.a[id] : T.next[read]); return op === BLOCK || op === LOOP ? scope(id, s) : s }
      let from = read === NONE ? T.a[id] : T.next[read]
      const armed = read !== NONE && (T.op[read] === THEN || T.op[read] === ELSE), parts = []
      if (!armed) for (; from !== NONE; from = T.next[from]) {
        if (T.op[from] < 0 || T.op[from] === RESULT) continue
        if (T.op[from] === THEN || T.op[from] === ELSE) { parts.push(from); continue }
        const s = visit(from)
        if (s !== OPEN) return s
      }
      return parts.length ? arms(parts) : effect(id)
    }
    return { run, past, holds, places }
  }
  // Whether every path of a call stores what it is handed at a parameter; one asked again as it is read does not.
  const keepsArg = new Map()
  const keepsHanded = (name, i) => {
    const rec = info.get(name), key = name + ' ' + i
    if (rec == null) return false
    if (keepsArg.has(key)) return keepsArg.get(key)
    keepsArg.set(key, false)
    const params = []
    for (let c = T.next[T.a[rec.f]]; c !== NONE && isHeader(c); c = T.next[c]) if (T.op[c] === PARAM) params.push(text(T.a[c]))
    const answer = params[i] != null && follower(rec, NONE, new Set([params[i]])).run(bodyStart(rec.f)) === KEPT
    keepsArg.set(key, answer)
    return answer
  }
  const keptAt = new Map(), keptIn = new Map()
  const kept = (rec, id) => {
    const c = callsDirect(T.op[id]) ? text(T.a[id]) : null
    if (c === null) return false
    const left = ALLOCATOR.test(c) ? BACK : leavesBy(c)
    if (left !== BACK) return left === KEPT
    if (keptAt.has(id)) return keptAt.get(id) !== LOST
    guarded(rec, bodyStart(rec.f))
    const at = follower(rec, id, new Set())
    let s = OPEN
    for (let n = id; s === OPEN; ) {
      const p = n < up.length ? up[n] : -2
      if (p === -2 || p !== NONE && (T.op[p] === TRY_TABLE || T.op[p] === TRY)) s = LOST   // (a throw past the place goes on in its handler)
      else if (p === NONE) { s = at.run(T.next[n]); if (s === OPEN) s = at.holds(lastOf(rec.f)) ? BACK : LOST }
      else { s = at.past(p, n); n = p }
    }
    if (s === GONE) s = LOST   // (`doomed` answers for it)
    keptAt.set(id, s)
    if (s === KEPT) keptIn.set(id, at.places)
    return s !== LOST
  }
  // What a call of a function of the program leaves, but for what the rounds around its calls give back (`passing`):
  // KEPT, nothing but what it stored; BACK, its value; LOST, more than that.
  const leavings = new Map(), passing = new Set()
  const leavesBy = (name) => {
    if (leavings.has(name)) return leavings.get(name)
    leavings.set(name, LOST)
    const rec = info.get(name)
    let left = rec == null || name.startsWith('$__') ? LOST : KEPT
    if (left === KEPT) eachBody(rec.f, (id) => {
      if (left === LOST) return false
      if (!makesAt(rec, id) || passing.has(name) && !spared(rec, id) && guarded(rec, id)) return
      if (!spared(rec, id)) left = LOST
      else if (keptAt.get(id) === BACK) left = BACK
    })
    leavings.set(name, left)
    return left
  }
  const spared = (rec, id) => callsDirect(T.op[id]) && LEAVES_LITTLE.test(text(T.a[id])) || doomed(rec, id) || kept(rec, id)
  // A lowering told ahead of the value it stands for: a store's receiver is noted before its
  // operand is made (`kept.push(new Float64Array(n))` lowers the flag to `kept`, then allocates),
  // so the frame has entered by then, as at a place. One that takes the value (`__esc_put…`)
  // tells of a value made already: a frame that has not entered made none of its own.
  const TELLS_MADE = new Set(['$__esc_put', '$__esc_put_elem'])
  const notesAhead = (id) => {
    const op = T.op[id]
    if (op === GLOBAL_SET) return text(T.a[id]) === '$__esc' && !clearsFlag(id)
    if (!callsDirect(op)) return false
    const c = text(T.a[id])
    return LOWERS.has(c) && !TELLS_MADE.has(c)
  }
  // Where a conditional frame enters. Its places (above) are where it may first make something
  // of its own or be told of it, and the frame's state at an instruction is read off the text
  // as it runs (`flow`, in each frame's rewrite): not entered, entered on some of the paths
  // that reach it, entered on all, or not reached. A place met before the frame has surely
  // entered takes an entry ahead of its statement, and the instructions after that in its
  // sequence are inside the frame, a loop's and a handler's with them. Where paths meet, a
  // frame entered on one and not on another is entered on some, and a return or the function's
  // end so reached tests the mark before it gives back. Two kinds of place, by what an entry
  // there costs:
  // - **the program's** (an allocation, a call of its function, a table call, the note ahead of
  //   a store it wrote) enters where the entry is free: every return its path reaches is past
  //   it, so no test stands anywhere and a
  //   call pays the frame it had or none. The body past an early return; an arm that leaves the
  //   function (`if (node === null) return new Node(key)`, an error made to be thrown); an arm
  //   past which only the function's tail runs, a few statements of no control (`tailOf`), which
  //   then runs a copy of them and leaves by it. Where such an entry would meet a path that has
  //   not entered (an arm that runs on into the body) it goes ahead of the innermost statement
  //   both run through (`outward`): how often the arm is taken is the data's, and an entry there
  //   runs on no call that leaves before it, where the frame's top ran on every one (a walk that
  //   asks whether a cell is worth visiting and mostly returns). A parser's
  //   operator handler, whose arms parse the right operand on 250 thousand of 293 thousand
  //   calls, read 0.5 to 2.3% behind on six x64 machines with the tests of such entries, for
  //   0.14% more operators run.
  // - **the runtime's**, a place in an arm that does nothing of the program's (`ownArm`: no
  //   store to memory or to a binding of the module, no call but of the runtime's helpers): the
  //   slow path of an operation (a coercion, a key that names no element, an addition of what
  //   may be strings), a barrier's note of a store that stands outside it. It enters in its arm
  //   behind the tests: rare, or a helper's work the entry's call is small beside (a method
  //   moving a disk between piles, where a key names no element), and a call that takes no such
  //   arm pays one test of the mark as it returns. A note at the head of the program's own
  //   store is not that (`if (k != null) { jobs.push(k, v); return none }`, taken on nearly
  //   every call of a promise's completion: entered there by the kernel, its work was the
  //   frame's top again and a call).
  // Until it enters a frame runs as its caller's code does, in the frame around or in none: it
  // has made nothing, what a frame it called kept was kept by an escape its caller's flag
  // holds, and a lowering it ran told of a value older than its mark (`notesAhead` is a place
  // for that).
  // The entry goes ahead of the whole handler where a place stands under one, whose own protocol
  // brackets it (a `try` holds the base it began with and its handler puts that back, a mark
  // this frame's entry inside it would lose with the flag's reader still running); and of the
  // whole loop where it would come round with the frame entered on a turn and not as it began
  // (an entry in a loop stands only in an arm that leaves the function: a rule checked each
  // turn, its error made to be thrown). Where every path through a statement enters, and more
  // than one entry is written in it, one stands ahead of it. The frame keeps its top where the
  // statement an entry comes to runs on every call, and where the function holds a protocol of
  // its own the outermost frame's entry resets (a scope of the log).
  const LOOP = intern('loop'), EQZ = intern('i32.eqz')
  const BR = intern('br'), BR_TABLE = intern('br_table')
  // Whether an arm is the runtime's own: nothing of the program's is done in it.
  const ownArm = (arm) => {
    let own = true
    walk(arm, (id) => {
      if (!own) return false
      const op = T.op[id]
      if (op < 0) return
      if (isStore(id) || callsTable(op) || callsRef(op)) own = false
      else if (op === GLOBAL_SET) { const g = text(T.a[id]); own = g.startsWith('$__') && !userGlobals.has(g.slice(1)) }
      else if (callsDirect(op)) { const c = text(T.a[id]); own = c.startsWith('$__') && !c.startsWith('$__alloc') }
    })
    return own
  }
  // The statements a frame's places stand in, each with whether a place of the program's is
  // among them (PROG) and whether a handler stands around it (INSIDE); null where the function
  // holds a protocol of its own, or a place no parent is known of. A place on a path that only
  // throws is entered for none, where the frame has another.
  const PROG = 1, INSIDE = 2
  // A `try` saves the outermost frame's mark in a local as it opens, ahead of its handler and in a
  // block around it, and a catch puts it back (compile/emit/statements.js baseHeld): a frame entered
  // between the two would lose the mark it set, and what it makes past the catch would be stored as a
  // value older than every frame, freed under its holder.
  const savesBase = (id) => T.op[id] === LOCAL_SET && T.op[T.next[T.a[id]]] === GLOBAL_GET && text(T.a[T.next[T.a[id]]]) === '$__base' ? text(T.a[id]) : null
  const putsBase = (id) => T.op[id] === GLOBAL_SET && text(T.a[id]) === '$__base' && T.op[T.next[T.a[id]]] === LOCAL_GET ? text(T.a[T.next[T.a[id]]]) : null
  const placed = (rec) => {
    if (rec.refs || rec.calls.has(PARK_SAFE)) return null
    // (the parents as `guarded` fills them, before anything of the function is rewritten)
    guarded(rec, bodyStart(rec.f))
    const stmts = new Map(), arms = new Map(), places = [], saved = new Set(), put = []
    eachBody(rec.f, (id) => {
      if (makesAt(rec, id) || notesAhead(id)) places.push(id)
      const save = savesBase(id), back = putsBase(id)
      if (save !== null) saved.add(save)
      if (back !== null) put.push(back)
    })
    // (a mark put back from where no statement is seen to save it)
    if (put.some(name => !saved.has(name))) return null
    const lasting = places.filter(id => !doomed(rec, id))
    let known = true
    for (const id of lasting.length ? lasting : places) {
      let top = NONE, inside = 0, arm = NONE
      for (let n = id; ; n = up[n]) {
        const p = n < up.length ? up[n] : -2
        if (p === -2) { known = false; break }
        if (top === NONE && (p === NONE || SEQUENCE.has(T.op[p]))) top = n
        if (p === NONE) break
        const op = T.op[p]
        if (op === TRY_TABLE || op === TRY) inside = INSIDE
        else if (arm === NONE && (op === THEN || op === ELSE)) arm = p
      }
      if (arm !== NONE && !arms.has(arm)) arms.set(arm, ownArm(arm))
      stmts.set(top, (stmts.get(top) ?? 0) | inside | (arm !== NONE && arms.get(arm) ? 0 : PROG))
    }
    return known && stmts.size > 0 ? stmts : null
  }
  // The statement an instruction stands in, itself where it is one; the outermost handler around it, NONE for none.
  const statementOf = (id) => {
    let n = id
    while (up[n] !== NONE && !SEQUENCE.has(T.op[up[n]])) n = up[n]
    return n
  }
  const handlerOf = (id) => {
    let h = NONE
    for (let n = up[id]; n !== NONE; n = up[n]) if (T.op[n] === TRY_TABLE || T.op[n] === TRY) h = n
    return h
  }
  // The statement an entry ahead of `id` goes ahead of: itself, or the outermost save it would stand past.
  const outOfSaves = (f, id) => {
    let at = id
    for (let n = id; n !== NONE; n = up[n]) {
      const p = up[n]
      if (p !== NONE && !SEQUENCE.has(T.op[p])) continue
      let save = NONE, held = null
      for (let c = p === NONE ? bodyStart(f) : T.a[p]; c !== n && c !== NONE; c = T.next[c]) {
        if (T.op[c] < 0) continue
        if (save === NONE) { held = savesBase(c); if (held !== null) save = c }
        else if (putsBase(c) === held) save = NONE
      }
      if (save !== NONE) at = save
    }
    return at
  }
  // A frame with no place makes nothing of its own on any call, and gives nothing back on any:
  // a callee that is a frame leaves something only where an escape lowered the flag below its
  // mark, and the first to do so in a call began at this frame's mark, so the flag stands below
  // this frame's too. It takes no frame, and its call is no place of a caller's whatever is
  // asked of its result (what it returns it did not make); a frame whose only places were such
  // calls is one too. So is one whose every place is spared: a method that checks and throws,
  // indexes by a key or compares a value no kind proves (its saved words stood live across its
  // calls, a disk's move between piles a fifth slower for them). The little such an arm leaves is
  // the frame's around it, the loop's or the host's to free. The host's own keep theirs (the host
  // releases by it).
  // So is one whose places all stand where a call may pass them by (an arm, past a way out: not what
  // each round of a loop in it makes past the loop's own test, `eachRound`), and whose every call is a
  // round's of a loop that gives its rounds back (`rounds`): the loop frees what a few of the calls
  // made, where the frame was carried by all of them.
  // A loop of the function's own that gives memory back asks for no frame: open, it is the scope of the
  // flag and of its log, whatever stands around it (module/core/reach.js `__loop_open`).
  // Of the frames that may take none, all are taken for such until one is found a place: what
  // calls itself, or another round a cycle, makes nothing by that call alone.
  // The loops that give memory back as they run: a release stands in its loop, what its site does past
  // its due in a loop of its own around the one it serves (optimize/loop-compact.js).
  const callers = new Map(), giving = new Set(), live = new Set(['$__start', ...exported, ...hosted, ...table])
  const loopOf = (id) => { let n = up[id]; while (n >= 0 && T.op[n] !== LOOP) n = up[n]; return n >= 0 ? n : NONE }
  // Whether an instruction stands in a loop with no arm between
  const eachRound = (id) => { let n = up[id]; while (n >= 0 && T.op[n] !== LOOP && T.op[n] !== THEN && T.op[n] !== ELSE) n = up[n]; return n >= 0 && T.op[n] === LOOP }
  // Whether every call of a function stands in a loop that gives back its rounds, the innermost around it, or in a
  // function of which the same holds. A cycle of calls has no such loop.
  const rounds = new Map()
  const inRounds = (name) => {
    if (rounds.has(name)) return rounds.get(name)
    rounds.set(name, false)
    let all = callers.has(name)
    if (all) for (const c of callers.get(name)) {
      const rec = info.get(c)
      let bare = false   // a call of it here that no loop of this function is around
      eachBody(rec.f, (id) => {
        if (!all || !callsDirect(T.op[id]) || text(T.a[id]) !== name) return
        guarded(rec, bodyStart(rec.f))
        const n = loopOf(id)
        if (n === NONE) bare = true
        else if (!giving.has(n) && !giving.has(loopOf(n))) all = false
      })
      if (!all || bare && !inRounds(c)) { all = false; break }
    }
    rounds.set(name, all)
    return all
  }
  phase(() => {
    const open = frames.filter(fr => !exported.has(fr.name) && !hosted.has(fr.name) && !fr.rec.refs && !fr.rec.calls.has(PARK_SAFE))
    // (of the functions some export, the module's start or its table reaches: the treeshake comes after)
    const EXPORT = intern('export')
    for (const [name, rec] of info) for (let c = T.next[T.a[rec.f]]; c !== NONE && isHeader(c); c = T.next[c]) if (T.op[c] === EXPORT) live.add(name)
    for (const name of live) {
      const rec = info.get(name)
      if (rec === undefined) continue
      for (const c of rec.calls) { live.add(c); (callers.get(c) ?? callers.set(c, new Set()).get(c)).add(name) }
      if (rec.calls.has(LOOP_DUE)) eachBody(rec.f, (id) => {
        if (T.op[id] === CALL && text(T.a[id]) === LOOP_DUE && !(idles && !(doesAt(id) & DOES.COMPACTS))) { guarded(rec, bodyStart(rec.f)); giving.add(loopOf(id)) }
      })
    }
    for (const fr of open) placeless.add(fr.name)
    for (let fell = true; fell;) {
      fell = false
      leavings.clear(); keptAt.clear()   // (what a call leaves may have changed)
      for (const fr of open) if (inRounds(fr.name)) passing.add(fr.name)
      for (const fr of open) {
        if (!placeless.has(fr.name)) continue
        const passes = passing.has(fr.name)
        let has = false, noted = false, hands = false
        fr.spares = false
        eachBody(fr.f, (id) => {
          if (has) return false
          if (notesAhead(id)) noted = true
          else if (makesAt(fr.rec, id)) { if (spared(fr.rec, id)) { fr.spares = true; if (keptAt.get(id) === BACK) hands = true } else if (passes && guarded(fr.rec, id) && !eachRound(id)) fr.spares = true; else has = true }
        })
        if (!has && hands && !handing.has(fr.name)) { handing.add(fr.name); tableMakes = null; fell = true }
        if (!has && (!noted || fr.spares)) continue
        placeless.delete(fr.name); tableMakes = null; fell = true
      }
    }
    for (const fr of open) if (placeless.has(fr.name)) report?.(fr.name, fr.spares ? 'no place: what it makes is kept, thrown, a container\'s, the log\'s or a conversion\'s' : 'no place: what it calls gives back all it made')
  })
  // The loops of the program's code whose rounds leave what they make: the innermost loop around a place
  // nothing keeps (`spared`), or a store the next round makes at the same address does, with no release of its
  // own. What a compaction does past its due is a loop of its own around the one it serves, and no written
  // one; a recursion's rounds are no loop the program wrote.
  const replaced = (id, loop) => {
    const places = keptIn.get(id)
    if (!places?.length || places.includes(NONE)) return false
    const sets = new Map()   // what the loop puts in each local it writes: the one value, NONE for more
    walk(loop, (n) => { if (T.op[n] === LOCAL_SET || T.op[n] === LOCAL_TEE) { const l = text(T.a[n]); sets.set(l, sets.has(l) ? NONE : T.next[T.a[n]]) } })
    const same = (at, seen) => {
      let out = true
      walk(at, (n) => {
        if (T.op[n] < 0) return
        if (T.op[n] === LOCAL_GET) { const l = text(T.a[n]), v = sets.get(l); if (v !== undefined && (v === NONE || seen.includes(l) || !same(v, [...seen, l]))) out = false }
        else if (/\.load|^(return_)?call/.test(opText(n) ?? '')) out = false
      })
      return out
    }
    return places.every((p) => same(operands(p)[0], []))
  }
  if (adviseLoop) phase(() => {
    for (const name of live) {
      const rec = info.get(name)
      if (!rec?.censused) continue
      eachBody(rec.f, (id) => {
        if (!makesAt(rec, id)) return
        guarded(rec, id)
        for (let n = up[id]; n >= 0; n = up[n]) {
          if (restoring.has(n)) return
          if (T.op[n] !== LOOP || ROUNDS.test(text(T.a[n]) ?? '')) continue
          const around = loopOf(n)
          if (!giving.has(n) && !(giving.has(around) && !T.locations?.has(around)) && (!spared(rec, id) || replaced(id, n))) adviseLoop(name, T.locations?.get(n) ?? null)
          return
        }
      })
    }
  })
  // The frame's state at an instruction: not reached, not entered (0), entered on some paths
  // (1), entered with the runtime's places alone passed (2), entered with one of the program's
  // passed (3).
  const DEAD = -1
  // The state where two paths meet; APART where one has passed the program's place and the
  // other may not have entered: an entry that is no longer free.
  const APART = -2
  const meet = (a, b) => a === DEAD ? b : b === DEAD ? a : a === b ? a : a >= 2 && b >= 2 ? 3 : a === 3 || b === 3 ? APART : 1
  // The nodes of a statement of no control, -1 for another: one a copy of which runs as the
  // statement does wherever it stands (`last`: the function's last, which may be its return).
  const CONTROL = new Set([BLOCK, LOOP, IF, THEN, ELSE, TRY_TABLE, TRY, RETURN, RETURN_CALL, RETURN_CALL_INDIRECT, RETURN_CALL_REF])
  const plain = (id, last) => {
    let n = 0
    walk(id, (c) => {
      if (n < 0) return false
      if ((CONTROL.has(T.op[c]) || BRANCHES.has(T.op[c])) && !(last && c === id && T.op[c] === RETURN)) { n = -1; return false }
      n++
    })
    return n
  }
  // A function's tail: its last statements, of no control and TAIL nodes at most, behind an
  // `if`, the last of them its result. `{ at, run }`: the `if`, and the statements past it;
  // null for none.
  const TAIL = 16
  const tailOf = (f) => {
    const body = []
    for (let c = bodyStart(f); c !== NONE; c = T.next[c]) if (T.op[c] >= 0) body.push(c)
    let k = body.length, size = 0
    while (k > 0) {
      const n = plain(body[k - 1], k === body.length)
      if (n < 0 || size + n > TAIL) break
      size += n; k--
    }
    if (k === 0 || k === body.length || T.op[body[k - 1]] !== IF) return null
    return { at: body[k - 1], run: body.slice(k) }
  }
  phase(() => { for (const frame of frames) {
    if (placeless.has(frame.name)) continue
    const f = frame.f, name = frame.name, rec = frame.rec, types = frame.types, resultType = frame.resultType, cond = frame.cond, bump = frame.bump, tails = frame.tails
    const declared = new Set()
    for (let c = T.next[T.a[f]]; c !== NONE; c = T.next[c]) if (T.op[c] === LOCAL) declared.add(text(T.a[c]))
    let id = 0
    while (declared.has(`$${MARK}heap_save${id}`) || declared.has(`$${MARK}arena_ret${id}`) || declared.has(`$${MARK}esc_save${id}`)) id++
    const save = `$${MARK}heap_save${id}`, ret = `$${MARK}arena_ret${id}`
    const esave = cond ? `$${MARK}esc_save${id}` : null, bsave = cond ? `$${MARK}esc_base${id}` : null
    // one local a result: the first by the name a single result has
    const rets = types.map((t, i) => i === 0 ? ret : `${ret}_${i}`)
    const ask = asked.has(name) || numberResult.has(name) ? { rets, types, numeric: numberResult.has(name) } : null
    // Several results stand on the stack as their expressions end, however
    // many expressions made them (a call may yield all): the locals take them
    // last first, and yield them in order past the restore.
    const taken = () => rets.map((r) => { const s = node(LOCAL_SET); push(s, str(r)); return s }).reverse()
    const enter = () => [localSet(save, heapGet()), localSet(esave, escGet()), ...(folds ? [handOver(esave)] : []), escSet(i32c(-1)), baseEnter(save, bsave, reach || folds)]
    // (a frame entered on some paths holds a mark on those alone: nothing to give back on the others, no flag to put back)
    const leave = (s) => {
      const gives = restore(save, esave, bsave, ask, bump)
      if (s !== 1) return gives
      const iff = node(IF); push(iff, localGet(save))
      const then = push(iff, node(THEN)); for (const n of gives) push(then, n)
      return [iff]
    }
    // `return X` yields X through the result local after the restore.
    // Several results stay under the `return` itself, its operands in a row
    // (a block of several results names a type, which the encoder indexes
    // wrongly past the 64th). The restore stands at each return,
    // not once past a block every return leaves for: a branch to it merges
    // every path's values there, which measured slower on V8 than the copies.
    const yields = (id, s) => {
      if (types.length > 1) {
        for (const n of taken()) push(id, n)
        for (const n of leave(s)) push(id, n)
        for (const r of rets) push(id, localGet(r))
        return
      }
      const value = T.a[id]
      const block = node(BLOCK)
      push(push(block, node(RESULT)), str(resultType))
      T.next[value] = NONE
      push(block, localSet(ret, value))
      for (const n of leave(s)) push(block, n)
      for (const r of rets) push(block, localGet(r))
      T.a[id] = block
    }
    // The walk of the frame's states (the rule above `placed`), run twice where the frame may
    // enter late: once to ask whether it does (`keepsTop`: a place that needs an entry runs on
    // every call), again for each entry that moves outward, then writing. `stmts` null is a
    // frame entered at its top: every return gives back, as does the function's end.
    let stmts = cond && optimize?.rewindGuard !== false ? placed(rec) : null   // (the tests are bytes for speed, as the comparison before a release is)
    const tail = stmts !== null && types.length === 1 ? tailOf(f) : null
    let write = false, keepsTop = false, entries = 0, names = [], joined = [], owners = []
    // The construct whose paths met apart, or that a place asks its entry ahead of: NONE for a place on every call.
    let apart = NONE
    // The outermost construct a path that may not have entered leaves for, by its place in `names`: -1 the function's end.
    let passed = Infinity
    const outward = (id) => { keepsTop = true; if (apart === NONE) apart = id }
    // An arm the frame has entered in leaves by a copy of the function's tail.
    const leaveByTail = (arm) => {
      const run = tail.run, n = run.length - 1
      for (let i = 0; i < n; i++) push(arm, clone(run[i]))
      let r = clone(run[n])
      if (T.op[r] !== RETURN) { const value = r; r = node(RETURN); push(r, value) }
      push(arm, r)
      yields(r, 3)
    }
    const met = (a, b, id) => {
      const m = meet(a, b)
      if (m !== APART) return m
      outward(id)
      return 1
    }
    const branch = (label, s) => {
      const name = text(label)
      let k = names.length - 1
      if (name === null) k -= T.imm[label]
      else if (name.charCodeAt(0) === 36) while (k >= 0 && names[k] !== name) k--
      else k -= +name
      if ((s === 0 || s === 1) && k < passed) passed = k
      if (k < 0) keepsTop = true
      else joined[k] = met(joined[k], s, owners[k])
    }
    // The state past an instruction, from the state ahead of it; for a sequence, past its
    // statements (`ends`: the function ends where the sequence does). An entry goes ahead of a
    // place's statement: whole and in line outside an arm, and in one for the program's place
    // where the frame has not entered; else the kernel's call, few bytes for a path few calls
    // run (such arms are many: three.js's Quaternion.slerpFlat holds 76); behind the mark's
    // test where the frame may have entered. A return inside a return's operand leaves before
    // the one around it (a dispatched tail call: each arm returns its call) and is written
    // first. A return reached before any entry leaves a frame that never entered, and stays as
    // written.
    const flow = (id, s, ends, sequence) => {
      if (sequence) {
        const parent = id
        let prev = NONE, last = NONE
        if (id === f) { prev = T.a[f]; while (T.next[prev] !== NONE && isHeader(T.next[prev])) prev = T.next[prev] }
        const first = prev === NONE ? T.a[id] : T.next[prev]
        if (id === f) last = tail !== null ? tail.at : NONE
        else if (ends) for (let c = first; c !== NONE; c = T.next[c]) if (T.op[c] >= 0) last = c
        for (let c = first; c !== NONE; prev = c, c = T.next[c]) {
          if (T.op[c] < 0) continue
          const flags = stmts !== null && s >= 0 && s < 3 ? stmts.get(c) : undefined
          if (flags !== undefined && s === 2) { if ((flags & PROG) !== 0) s = 3 }
          else if (flags !== undefined) {
            if (!write && (flags & INSIDE) !== 0) { outward(handlerOf(c)); return s }
            if (!write && !guarded(rec, c)) { keepsTop = true; return s }
            entries++
            if (write) {
              let nodes
              if ((T.op[parent] === THEN || T.op[parent] === ELSE) && (s === 1 || (flags & PROG) === 0)) {
                const call = node(CALL); push(call, str(lateKernel()))
                nodes = [localSet(esave, escGet()), localSet(bsave, baseGet()), localSet(save, call)]
              } else nodes = enter()
              if (s === 1) {
                const unentered = node(EQZ); push(unentered, localGet(save))
                const iff = node(IF); push(iff, unentered)
                const then = push(iff, node(THEN)); for (const n of nodes) push(then, n)
                nodes = [iff]
              }
              for (const n of nodes) { insertAfter(parent, prev, n); prev = n }
            }
            s = (flags & PROG) !== 0 ? 3 : 2
          }
          const had = entries, before = passed
          passed = Infinity
          s = flow(c, s, c === last, false)
          if (keepsTop && !write) return s
          // Every path through the statement enters, at more than one place: ahead of it once.
          if (!write && entries > had + 1 && passed >= names.length && s !== 0 && s !== 1 && outOfSaves(f, c) === c) { stmts.set(c, s === 2 ? 0 : PROG); entries = had + 1 }
          if (before < passed) passed = before
        }
        return s
      }
      const op = T.op[id]
      if (op === IF) {
        names.push(text(T.a[id])); joined.push(DEAD); owners.push(id)
        let then = NONE, other = NONE
        for (let c = T.a[id]; c !== NONE; c = T.next[c]) {
          if (T.op[c] === THEN) then = c
          else if (T.op[c] === ELSE) other = c
          else if (T.op[c] >= 0) s = flow(c, s, false, false)
        }
        let a = then === NONE ? s : flow(then, s, ends, true), b = other === NONE ? s : flow(other, s, ends, true)
        names.pop(); owners.pop()
        const own = joined.pop()
        // Only the function's tail runs past the `if`, and one arm has the program's entry where
        // the other path has none: that arm leaves by its own copy of the tail, and nothing meets.
        if (ends && meet(a, b) === APART) {
          if (write) leaveByTail(a === 3 ? then : other)
          if (a === 3) a = DEAD
          else b = DEAD
        }
        return met(met(a, b, id), own, id)
      }
      if (op === BLOCK || op === LOOP || op === TRY_TABLE || op === TRY) {
        // (a handler of the older form runs from wherever its body threw: not read here)
        if (op === TRY && s !== 3) outward(id)
        // (a turn of a loop inside the frame that passes the program's place: every turn has, as far as this reads)
        if (op === LOOP && s === 2) walk(id, (c) => { if (s === 2 && ((stmts.get(c) ?? 0) & PROG) !== 0) s = 3 })
        names.push(text(T.a[id])); joined.push(DEAD); owners.push(id)
        const out = flow(id, s, false, true)
        names.pop(); owners.pop()
        const own = joined.pop()
        if (op !== LOOP) return met(out, own, id)
        // A branch to a loop's label goes back into it: the frame as entered there as where the loop began.
        if (own !== DEAD && own !== s && !(own >= 2 && s >= 2)) outward(id)
        return out
      }
      for (let c = T.a[id]; c !== NONE; c = T.next[c]) if (T.op[c] >= 0) s = flow(c, s, false, false)
      if (BRANCHES.has(op)) {
        for (let c = TAGGED.has(op) ? T.next[T.a[id]] : T.a[id]; c !== NONE && T.op[c] < 0; c = T.next[c]) branch(c, s)
        return op === BR || op === BR_TABLE ? DEAD : s
      }
      if (EXITS.has(op) && (s === 0 || s === 1)) passed = -1
      if (op === RETURN) {
        if (write && T.a[id] !== NONE && (s > 0 || (s === DEAD && stmts === null))) yields(id, s)
        return DEAD
      }
      if (EXITS.has(op) || TRAPS.has(op) || (callsDirect(op) && neverReturns(text(T.a[id]), id))) return DEAD
      return s
    }
    // The body from its first instruction: the state its end is reached in.
    const body = () => flow(f, stmts === null ? 3 : 0, false, true)
    if (stmts !== null) {
      // Each entry asked for further out is one more place of the program's, ahead of its statement.
      for (;;) {
        body()
        const at = keepsTop && apart !== NONE ? outOfSaves(f, statementOf(apart)) : NONE
        if (at === NONE || ((stmts.get(at) ?? 0) & PROG) !== 0) break
        stmts.set(at, PROG | (handlerOf(at) === NONE ? 0 : INSIDE))
        keepsTop = false; apart = NONE; passed = Infinity; entries = 0; names = []; joined = []; owners = []
      }
      if (keepsTop || entries === 0) stmts = null
      keepsTop = false; names = []; joined = []; owners = []
    }
    // `(return_call $k args…)` → `(return (call $k args…))`: the children move
    // under a new call node, and the return wrapping treats it like any
    // other `return X`.
    for (const id of tails) {
      const call = node(CALL)
      T.a[call] = T.a[id]
      T.a[id] = call
      T.op[id] = RETURN
    }
    write = true
    const end = body()

    // The last instruction (a trailing comment atom is not it).
    let last = NONE, beforeLast = NONE
    for (let c = T.a[f], prev = NONE; c !== NONE; prev = c, c = T.next[c]) if (T.op[c] >= 0) { beforeLast = prev; last = c }
    const endsWithReturn = T.op[last] === RETURN || T.op[last] === RETURN_CALL
    // The fall-through value takes the same path, where the end is reached with the frame entered.
    if (!endsWithReturn && (stmts === null || end > 0)) {
      if (types.length === 1) {
        T.next[beforeLast] = NONE
        T.next[last] = NONE
        push(f, localSet(ret, last))
      } else for (const n of taken()) push(f, n)
      for (const n of leave(end)) push(f, n)
      for (const r of rets) push(f, localGet(r))
    }
    // Declarations and the save at the top of the body.
    let at = T.a[f]
    while (T.next[at] !== NONE && isHeader(T.next[at])) at = T.next[at]
    const results = rets.map((r, i) => local(r, types[i]))
    const entry = esave == null ? [local(save, 'i32'), ...results, localSet(save, heapGet())]
      : [local(save, 'i32'), local(esave, 'i32'), local(bsave, 'i32'), ...results,
        ...(stmts !== null ? [] : enter())]
    for (const n of entry) { insertAfter(f, at, n); at = n }
    if (esave != null) { flagged.add(name); readers.add(name); report?.(name, 'kept on a call that runs an escape: ' + (conditional.get?.(name) ?? rec.tapeFlagWhy)) }
  } })
  // A loop's state as it was emitted (emit/control-flow.js loopState): `(if past its due (then (local.set due (call
  // __loop_due …))))`, the local's name, or null.
  const dueAt = (id) => {
    if (T.op[id] !== IF) return null
    let then = NONE, n = 0
    for (let c = T.a[id]; c !== NONE; c = T.next[c]) { n++; if (T.op[c] === THEN) then = c }
    const s = n === 2 && then !== NONE ? T.a[then] : NONE
    if (s === NONE || T.next[s] !== NONE || T.op[s] !== LOCAL_SET) return null
    const v = T.next[T.a[s]]
    return v !== NONE && T.op[v] === CALL && text(T.a[v]) === LOOP_DUE && !(doesAt(v) & DOES.COMPACTS) ? text(T.a[s]) : null
  }
  // The local of the loop a statement closes (a call, under the question of its bit or not), or null.
  const closeAt = (id) => {
    let c = id
    if (T.op[id] === IF) {
      const then = T.next[T.a[id]]
      if (then === NONE || T.op[then] !== THEN || T.next[then] !== NONE || T.a[then] === NONE || T.next[T.a[then]] !== NONE) return null
      c = T.a[then]
    }
    if (T.op[c] !== CALL || text(T.a[c]) !== LOOP_CLOSE) return null
    const v = T.next[T.a[c]]
    return v !== NONE && T.op[v] === LOCAL_GET ? text(T.a[v]) : null
  }
  // Whether every loop of a function that only releases stands as emitted, so its state can go whole.
  const stated = (rec) => {
    let calls = 0, whole = 0
    eachBody(rec.f, (id) => { if (dueAt(id) !== null) whole++; if (T.op[id] === CALL && text(T.a[id]) === LOOP_DUE && !(doesAt(id) & DOES.COMPACTS)) calls++ })
    return calls === whole
  }
  const unstate = (rec) => {
    const dues = new Set()
    eachBody(rec.f, (id) => { const due = dueAt(id); if (due !== null) dues.add(due) })
    walk(rec.f, (id, parent) => {
      if (parent === NONE) return
      if (dueAt(id) !== null || dues.has(closeAt(id))) { remove(parent, id); return false }
    })
  }
  // The flag is read by the conditional frames rewound here, through the
  // host by the conditional exports it releases, by a loop that gives memory back
  // as it runs and by a phase checkpoint (`readers`): every function they can reach keeps its writes; elsewhere they go.
  for (const [name, rec] of info) if (rec.reader || rec.eases && !stated(rec)) readers.add(name)
  const reached = new Set(), work = heapless ? [] : [...readers]
  for (let viaTable = false; work.length;) {
    const n = work.pop()
    if (reached.has(n)) continue
    reached.add(n)
    const r = info.get(n)
    if (!r) continue
    for (const c of r.calls) work.push(c)
    if (r.resolved) for (const t of r.targets) work.push(t)
    else if (r.indirect && !viaTable) { viaTable = true; for (const t of table) work.push(t) }
  }
  phase(() => {
    const idle = [...info].filter(([name, rec]) => rec.eases && !reached.has(name))
    for (const [, rec] of idle) unstate(rec)
    // where none is left, nothing is open for a handler or the host to close
    const KERNELS = /^\$__loop_/, calls = (rec, callee) => { let any = false; eachBody(rec.f, (id) => { if (any) return false; if (T.op[id] === CALL && text(T.a[id]) === callee) any = true }); return any }
    if (!idle.length || [...info].some(([name, rec]) => !KERNELS.test(name) && rec.calls.has(LOOP_DUE) && calls(rec, LOOP_DUE))) return
    for (const [name, rec] of info) if (!KERNELS.test(name) && rec.calls.has(LOOP_UNWIND)) walk(rec.f, (id, parent) => {
      if (parent !== NONE && T.op[id] === CALL && text(T.a[id]) === LOOP_UNWIND) { remove(parent, id); return false }
    })
    for (let f = T.a[root]; f !== NONE; f = T.next[f]) if (T.op[f] === FUNC && text(T.a[f]) === '$__loop_left') { remove(root, f); break }
  })
  const lowersFlag = (id) => id !== NONE && (T.op[id] === GLOBAL_SET ? text(T.a[id]) === '$__esc' : T.op[id] === CALL && LOWERS.has(text(T.a[id])))
  const setsLocal = (id) => { let sets = false; walk(id, (n) => { if (sets) return false; if (T.op[n] === LOCAL_SET || T.op[n] === LOCAL_TEE) sets = true }); return sets }
  // `(if test (then lowerings…))`: an if whose only work is to lower the flag.
  const lowersOnly = (id) => {
    let then = NONE, n = 0
    for (let c = T.a[id]; c !== NONE; c = T.next[c]) { n++; if (T.op[c] === THEN) then = c }
    if (n !== 2 || then === NONE || T.a[then] === NONE) return false
    for (let c = T.a[then]; c !== NONE; c = T.next[c]) if (!lowersFlag(c) || setsLocal(c)) return false
    return true
  }
  // `(if test (then (local.set $mark …)…))`: an if whose only work is to move a
  // site's mark (emit/dispatch.js, past an operand that allocates).
  const marksOnly = (id) => {
    let then = NONE, n = 0
    for (let c = T.a[id]; c !== NONE; c = T.next[c]) { n++; if (T.op[c] === THEN) then = c }
    if (n !== 2 || then === NONE || T.a[then] === NONE) return false
    for (let c = T.a[then]; c !== NONE; c = T.next[c]) {
      if (T.op[c] !== LOCAL_SET || !isMark(c)) return false
      const value = T.next[T.a[c]]
      if (value !== NONE && setsLocal(value)) return false
    }
    return !setsLocal(T.op[T.a[id]] === THEN ? T.next[T.a[id]] : T.a[id])
  }
  // The flag lowered as the statement before the one that runs an escape: every
  // operand of a statement runs when it does, and each instruction keeps its
  // arity (a pass reading a `global.set`'s value takes its one operand).
  // the note stands before its lowering, which takes the flag to zero
  const noted = (f, why) => {
    const note = node(CALL), id = ++escNotes, before = node(GLOBAL_GET)
    push(before, str('$__esc'))
    push(note, str('$__esc_note')); push(note, i32c(id)); push(note, before); push(note, i32c(0))
    console.error(`esc-note ${id}: ${text(T.a[f])}: ${why}`)
    return note
  }
  const lowerBefore = (f, up, id, why) => {
    let n = id, p = up.get(n)
    if (p === undefined) throw new Error(`arena rewind: an escape of ${text(T.a[f])} left its body`)
    while (p !== NONE && !SEQUENCE.has(T.op[p])) { n = p; p = up.get(n) }
    const seq = p === NONE ? f : p
    let prev = NONE
    for (let c = T.a[seq]; c !== n; c = T.next[c]) prev = c
    const lower = escSet(i32c(0))
    insertAfter(seq, prev, lower)
    if (DBG_ESC && imports.has('$__esc_note')) insertAfter(seq, prev, noted(f, why))
  }
  const isMark = (id) => { const n = text(T.a[id]); return n !== null && n.startsWith('$' + MARK + ESC_MARK) }
  phase(() => { for (let f = T.a[root]; f !== NONE; f = T.next[f]) {
    if (T.op[f] !== FUNC) continue
    const name = text(T.a[f]), rec = name === null ? null : info.get(name)
    if (!reached.has(name)) {
      if (LOWERS.has(name)) continue
      const marks = []
      walk(f, (id, parent) => {
        if (parent === NONE) return
        // A check whose only work is the lowering (emit/dispatch.js: a growth
        // site's `(if (the heap moved) (then lower))`) goes whole, its test
        // with it, unless the test sets a local later code reads: that test
        // stays, dropped.
        if (T.op[id] === IF && lowersOnly(id)) {
          const test = T.op[T.a[id]] === THEN ? T.next[T.a[id]] : T.a[id]
          if (!setsLocal(test)) { remove(parent, id); return false }
          T.op[id] = DROP; T.a[id] = test; T.next[test] = NONE
          return false
        }
        // a mark moved for a check that goes with it
        if (T.op[id] === IF && marksOnly(id)) { remove(parent, id); return false }
        if (T.op[id] === GLOBAL_SET && text(T.a[id]) === '$__esc') { remove(parent, id); return false }
        // a lowering by a value: the value stays where reading it sets a local
        if (T.op[id] === CALL && LOWERS.has(text(T.a[id]))) {
          const value = T.next[T.a[id]]
          if (value === NONE || !setsLocal(value)) { remove(parent, id); return false }
          T.op[id] = DROP; T.a[id] = value
          return false
        }
        if (T.op[id] === LOCAL_SET && isMark(id)) marks.push([id, parent])
      })
      // What a growth site kept for its check (the heap's top, its receiver)
      // goes with the check, unless a pass before this one made later code
      // read the local: a receiver read twice is read once into it.
      if (marks.length) {
        const read = new Set()
        walk(f, (id) => { if ((T.op[id] === LOCAL_GET || T.op[id] === LOCAL_TEE) && isMark(id)) read.add(text(T.a[id])) })
        for (const [id, parent] of marks) {
          if (read.has(text(T.a[id]))) continue
          const value = T.next[T.a[id]]
          if (value === NONE || !setsLocal(value)) remove(parent, id)
          else { T.op[id] = DROP; T.a[id] = value }
        }
      }
      continue
    }
    if (!rec) continue
    if (rec.flagAt.length) {
      const up = new Map()
      eachBody(f, (n, p) => { up.set(n, p) })
      for (const id of rec.flagAt) lowerBefore(f, up, id, rec.flagWhy)
    }
    if (rec.entry) {
      let at = T.a[f]
      while (T.next[at] !== NONE && isHeader(T.next[at])) at = T.next[at]
      const lower = escSet(i32c(0))
      insertAfter(f, at, lower)
      if (DBG_ESC && imports.has('$__esc_note')) insertAfter(f, at, noted(f, 'entered: ' + rec.why))
    }
  } })
  if (heapless) flagged.clear()
  // The host is the outermost reader of a call it releases by the flag: what
  // such a call keeps is the host's to walk (interop.js).
  // Its log starts empty as the host sets its mark (link/sections.js `__base`).
  else if (reach && [...readers].some(n => hosted.has(n))) for (const name of [SURVIVE, ROOT_RESET]) {
    const e = push(root, node(intern('export')))
    push(e, str(`"__jz_${name.slice(3)}"`))
    push(push(e, node(FUNC)), str(name))
  }
  // The log the module makes as it starts (wat/assemble/stdlib-pull.js) goes
  // where no frame walks from it.
  if (rewrite && !(reach && !heapless && readers.size)) for (let f = T.a[root]; f !== NONE; f = T.next[f]) {
    if (T.op[f] !== FUNC || text(T.a[f]) !== '$__start') continue
    walk(f, (id, parent) => { if (parent !== NONE && T.op[id] === GLOBAL_SET && text(T.a[id]) === ROOTS) { remove(parent, id); return false } })
  }
  for (const k of kernels) push(root, fromWat(k))
  return { releasable, rewound, flagged, allocates: (name) => info.get(name)?.allocs ?? false, lists, why: (name) => info.get(name)?.why ?? null }
}
