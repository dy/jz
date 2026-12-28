/**
 * In-place compaction of what a loop keeps. An iteration that allocates and
 * lets some of it escape (into a binding of the function, a container made
 * before the loop) cannot restore the heap pointer at its start as a rewind
 * loop does (optimize/loop-rewind.js): what it kept would go with its
 * temporaries. Here the loop keeps what its roots reach, and no more: at the
 * top of an iteration, once the memory above the loop's mark holds twice
 * what the last compaction walked and megabytes besides, the kernel of
 * module/core/compact.js runs with the function's locals as roots beside the
 * module's globals, every local forwarded before the move. `s = x + s` and
 * `a = a.concat(b)` over a long loop then hold the live string or array and
 * at most a few megabytes besides, not every one they replaced. A walk
 * reaches what the module keeps below the mark as well (an old container may
 * name a new value), so its cost, not the memory above the mark it kept,
 * sets the next trigger: a module holding a million objects compacts a
 * loop's churn once per several times their size, not once per sixteen
 * megabytes. What the walk freed weighs it (`__gc_thresh`): a loop that keeps
 * what it makes, a builder pushing fresh records into an array older than it,
 * walks up to eight times less often than one that drops it.
 *
 * Roots: the f64 parameters and f64 locals live at the loop's top (a value
 * in one either names a block, which the kernel forwards, or is a number,
 * which it leaves), the locals among them holding a raw address by its
 * kind, and those holding the cell of a binding closures share
 * (active-function.js publishLoopRewinds). A cell is a root as an
 * environment's cell slot is (`__gc_cell`): the binding's value lies in it,
 * and a loop reading a closure named before it is defined reads it there
 * alone. Left out, a Map that closure's calls grew in the loop lost its table
 * to the first walk: the stub below the floor forwarded into the freed run, and
 * no root but the cell led to it. A local that holds a BigInt's bits is no root:
 * they may spell any block's box (ir/tag.js bitLocals). And the receivers the escape log names below
 * the floor (`__gc_begin`): memory older than the loop that a store gave a value
 * of its iterations, which no local may name by the time it walks (a record the
 * loop took the receiver from and deleted; a caller alone holds it). The loop
 * is the log's scope (emit/control-flow.js logScope), and a site whose log
 * cannot name every such receiver declines. Live by a backward pass over
 * the function's structured code, expressions included (a `local.set` kills,
 * a read brings in, a branch brings in what is live past its target, a loop
 * its own live-in as a fixed point), among the locals written at all.
 * A local nothing reads past the loop's top is left alone whatever it holds:
 * a stale address in it harms nothing, and a site's reads keep their locals
 * live across the loop, which the engine pays for in registers and the
 * module in code and compile memory (a function of hundreds of locals and a
 * dozen loops would otherwise carry thousands of root reads, and its
 * compiled size with them). Every root is forwarded at every compaction, so
 * no root holds an address of moved memory; a dead root's block stays one
 * round more. Values held outside the function (the module's bindings, the
 * host's handles, containers older than the loop) are reached from the
 * globals, from the locals that name them and from the log, and the host's pin keeps the
 * heap below what it holds. Memory below the loop's mark never moves, so no
 * address a caller holds changes.
 *
 * A later loop's floor never moves either: what an earlier loop of the same
 * call made after its last walk would stay below it for the rest of the call
 * (bench/stringify's warm-up loop left 5 MB under its timed loop). So an
 * outermost loop that ends at its own test walks once more as it ends, where
 * its last walk freed most of what it saw and the memory above its mark holds
 * the slack and half its window (\`__gc_end\`).
 *
 * Placed like the per-iteration rewind: after the lane vectorizer and the
 * loop passes, the loop found in its own function by its label. The marker
 * locals (`$<mark>lrcN`, `$<mark>lrcNth`) carry the mark and the threshold,
 * and a global of the site (`$__g_winN`) the window its last walk computed,
 * which its next entry takes up; link treats the kernels as the protocol's own
 * (optimize/arena-rewind.js). A caller's local across a spliced site names
 * memory below the floor, and reaches above it only through a logged stub.

 *
 * A loop whose iterations are released as well (emit/control-flow.js iterationRelease) asks the
 * compaction epoch past one comparison of the heap with its mark, and afresh: the site's kernels
 * are calls a later pass puts in the function, which the effects' solve (optimize/effects.js) takes
 * as `later`, and promoteGlobals asks the function's own row of it, so the epoch is never a local
 * read as the function is entered (it was, and a release after a compaction of the loop's own
 * walked the log the move had emptied and freed what an escape before it had kept,
 * test/iteration-release.js). The escape log names addresses the move changed: the move leaves it
 * full (`__gc_move`), so the frames around the loop, and around a phase's compaction, keep all
 * rather than read an empty log as nothing escaped and release what the move kept (an escape
 * before the loop's last walk, the round that leaves or its end walk, logged nothing after it).
 *
 * @module optimize/loop-compact
 */
import { T as MARK } from '../ast.js'
import { bitLocals, localsWritten } from '../ir.js'
import { liveSeq } from './liveness.js'
import { scalarOp } from './op-sets.js'

const HEADER = new Set(['export', 'param', 'result', 'local'])
const written = (label) => typeof label === 'string' ? label.replace(/(?:\.f\d+)+$/, '') : label
const clone = (n) => Array.isArray(n) ? n.map(clone) : n
// The locals of `fn` that hold a BigInt's bits: those it was emitted with, in a specialized path's copy too, and what the passes made of them.
const bitsOf = (fn, emitted) => {
  const held = new Set()
  for (const h of fn) if (Array.isArray(h) && (h[0] === 'local' || h[0] === 'param') && emitted.has(written(h[1]))) held.add(h[1])
  return bitLocals(fn, held)
}
// An expression asked twice answers the same and changes nothing: reads of locals, globals and
// memory and arithmetic over them (op-sets.js scalarOp), the memory's size, a null test; no write
// of a local (`while (--n)` tees what it reads), call, store or branch.
const repeatable = (n) => !Array.isArray(n) || (scalarOp(n[0]) || n[0] === 'memory.size' || n[0] === 'ref.is_null') && n.every((c, i) => i === 0 || repeatable(c))
// an expression of locals and constants alone, none of them in `set`
const localsOnly = (n, set) => !Array.isArray(n) || (n[0] === 'local.get' ? !set.has(n[1]) : !/^(global\.get|memory\.size)$|\.load/.test(n[0]) && n.every((c, i) => i === 0 || localsOnly(c, set)))
const branchesTo = (n, label) => Array.isArray(n) && ((n[0] === 'br' || n[0] === 'br_if') && n[1] === label || n[0] === 'br_table' && n.includes(label) || n.some(c => branchesTo(c, label)))
/** The test by which a loop leaves (its first `br_if` past the loop, the end
 *  test the site finds), as a condition asked again at the loop's top, or
 *  null: an expression asked twice to the same answer, and past statements
 *  ahead of it (an iteration's release) one of locals they do not write, the
 *  round never going on past it to the loop's next. */
const leavingTest = (loop) => {
  const at = loop.findIndex((c, i) => i > 1 && Array.isArray(c) && c[0] === 'br_if')
  const t = loop[at]
  if (!t || t.length !== 3 || t[1] === loop[1] || !repeatable(t[2])) return null
  if (at === 2) return t[2]
  const set = new Set()
  for (let i = 2; i < at; i++) { if (branchesTo(loop[i], loop[1])) return null; localsWritten(loop[i], set) }
  return localsOnly(t[2], set) ? t[2] : null
}
/** A compaction pays off once the kept memory holds the slack (`SLACK`,
 *  `optimize.compactSlack`) beyond twice what the last one walked, times
 *  what it freed of the memory above the floor (1 for a walk that freed most
 *  of it, up to 8 for one that freed nothing: a builder keeping what it made):
 *  a walk costs what it reaches, so the slack is megabytes, not a page, and a loop
 *  whose iterations keep a growing value pays a walk per few megabytes
 *  allocated, one whose live data is large pays one per several times that. Under pressure, as the memory's
 *  cap nears (less an eighth of the heap and `MARGIN` for the kernel's
 *  scratch), a compaction waits for `PRESSURE_SLACK` beyond an eighth of the
 *  walk instead: a walk per eighth of the live data, not per page. The kernel
 *  folds both rules into one heap address per compaction (`__gc_thresh`),
 *  so an iteration pays one comparison. */
const NONE = new Set()

/**
 * @param funcs  emitted function arrays
 * @param owners Map of function name (`$name`) → { labels: Set of loop labels, raw: [[`$local`, tag, aux]…] }
 * @param facts  the memory (shared, its maximum in pages), the module's globals, the loops that
 *               allocate nothing as optimized (quietOptimizedLoops) and the build's slack in bytes
 * @returns the names of the sites' window globals (i32, the slack to begin with), none where no
 *          compaction went in
 */
export function insertLoopCompacts(funcs, owners, { shared, memoryMax, globals, quietLoops, compactSlack }) {
  const windows = []
  if (!owners?.size || shared || !globals.has('__heap')) return windows
  // the memory's cap in bytes, as an i32: its declared maximum, else the address space
  const cap = (memoryMax > 0 && memoryMax < 65536 ? memoryMax * 65536 : 2 ** 32) | 0
  let id = 0
  for (const fn of funcs) {
    if (!Array.isArray(fn) || fn[0] !== 'func') continue
    const own = owners.get(fn[1])
    if (!own?.labels?.size) continue
    // the roots of a loop: the f64 parameters and f64 locals live at it, and
    // the raw addresses by kind among them
    const params = [], f64Locals = [], bits = own.bits && bitsOf(fn, own.bits)
    for (let i = 1; i < fn.length; i++) {
      const h = fn[i]
      if (!Array.isArray(h) || (h[0] !== 'local' && h[0] !== 'param') || h[2] !== 'f64' || bits?.has(h[1])) continue
      ;(h[0] === 'param' ? params : f64Locals).push(h[1])
    }
    // the raw addresses by kind among the i32 locals, a specialized path's
    // copy of a local (`$x.f0`, optimize/specialize.js) by the local's kind;
    // and the cells of the bindings closures share, each with whether it holds a value
    const rawKind = new Map(own.raw.map(([name, tag, aux, elem]) => [name, [tag, aux, elem]]))
    const cellKind = new Map(own.cells ?? [])
    const raws = [], cells = []
    for (const h of fn) {
      if (!Array.isArray(h) || (h[0] !== 'local' && h[0] !== 'param') || h[2] !== 'i32') continue
      if (rawKind.has(written(h[1]))) raws.push([h[1], ...rawKind.get(written(h[1]))])
      else if (cellKind.has(written(h[1]))) cells.push([h[1], cellKind.get(written(h[1]))])
    }
    const cellSet = new Set(cells.map(([n]) => n))
    // written: every parameter, whatever its type (a raw address or a box
    // comes in as one), and every local some instruction sets
    const writes = new Set(), i64Locals = []
    for (let i = 1; i < fn.length; i++) { const h = fn[i]; if (!Array.isArray(h)) continue; if (h[0] === 'param') writes.add(h[1]); if ((h[0] === 'local' || h[0] === 'param') && h[2] === 'i64' && !bits?.has(h[1])) i64Locals.push(h[1]) }
    // what each i32 and i64 local derives from: the f64 locals read in its
    // definitions, and what the i32 and i64 locals read there derive from
    // (a closure's environment address from its `$__env`, a hoisted data
    // address from the array's local): a site roots the source of a live one,
    // whose block it would otherwise take for garbage
    const sources = new Map(), f64Set = new Set([...params, ...f64Locals])
    const defs = []
    const noteWrites = (n) => {
      if (!Array.isArray(n)) return
      if (n[0] === 'local.set' || n[0] === 'local.tee') { writes.add(n[1]); if (!f64Set.has(n[1]) && !bits?.has(n[1])) defs.push(n) }
      for (let i = 1; i < n.length; i++) noteWrites(n[i])
    }
    noteWrites(fn)
    const reads = (n, into) => { if (!Array.isArray(n)) return into; if (n[0] === 'local.get' || n[0] === 'local.tee') into.add(n[1]); for (let i = 1; i < n.length; i++) reads(n[i], into); return into }
    for (const d of defs) for (const r of reads(d[2], new Set())) (sources.get(d[1]) ?? sources.set(d[1], new Set()).get(d[1])).add(r)
    for (let changed = true; changed;) {
      changed = false
      for (const [, set] of sources) for (const r of [...set]) if (!f64Set.has(r)) for (const s of sources.get(r) ?? []) if (!set.has(s)) { set.add(s); changed = true }
    }
    // what a compaction does, outside the loop: the loop's top tests the
    // heap against the threshold and leaves for it, and re-enters after.
    // `leaves`, the loop's own exit test where it opens the loop and changes
    // nothing: past the threshold on the round that is about to leave, the
    // kernel is asked from the heap's top, which it declines (what the round
    // leaves is its result; a loop around, or the host past the call, takes
    // what is garbage of it), where a walk then kept all it saw. A loop with
    // an end (`ends`) walks that round only where its end would, by
    // `__gc_end` on the window it has; declined, the threshold passes every
    // address, so the end that follows does not ask again on a window the
    // decline made.
    const compaction = (mark, thresh, win, read, leaves, ends, logged) => {
      const marks = [], fwds = []
      const derived = new Set()
      for (const n of read) for (const s of sources.get(n) ?? []) if (f64Set.has(s) || cellSet.has(s)) derived.add(s)
      const root = (n) => (read.has(n) || derived.has(n)) && writes.has(n)
      const f64 = [...params.filter(n => read.has(n) || derived.has(n)), ...f64Locals.filter(root)]
      // a box an i64 local holds (a value the optimizer narrowed, an error's
      // message): marked and forwarded as one, a number left alone (__gc_box)
      const i64 = i64Locals.filter(root)
      const raw = raws.filter(([name]) => read.has(name) && writes.has(name))
      // a cell: kept, its value walked (`__gc_cell`, a closure environment's cell alike)
      const cell = cells.filter(([name]) => root(name))
      for (const name of f64) {
        marks.push(['call', '$__gc_mark', ['i64.reinterpret_f64', ['local.get', name]]])
        fwds.push(['local.set', name, ['f64.reinterpret_i64', ['call', '$__gc_fwd', ['i64.reinterpret_f64', ['local.get', name]]]]])
      }
      for (const name of i64) {
        marks.push(['call', '$__gc_mark', ['local.get', name]])
        fwds.push(['local.set', name, ['call', '$__gc_fwd', ['local.get', name]]])
      }
      for (const [name, tag, aux] of raw) {
        marks.push(['call', '$__gc_mark', ['i64.reinterpret_f64', ['call', '$__mkptr', ['i32.const', tag], ['i32.const', aux], ['local.get', name]]]])
        fwds.push(['local.set', name, ['call', '$__gc_fwd_raw', ['local.get', name]]])
      }
      for (const [name, wide] of cell) {
        marks.push(['call', '$__gc_cell', ['local.get', name], ['i32.const', wide]])
        fwds.push(['local.set', name, ['call', '$__gc_fwd_raw', ['local.get', name]]])
      }
      // declined (the kernel has no room, a checkpoint holds parked data, the
      // stub log overflowed): asked again a slack later, or never past the end
      const later = ['i32.add', ['global.get', '$__heap'], ['i32.const', compactSlack]]
      let floor = ['local.get', mark], next = ['select', later, ['i32.const', -1], ['i32.gt_u', later, ['global.get', '$__heap']]]
      if (leaves) {
        floor = ['select', ['global.get', '$__heap'], floor, ends
          ? ['if', ['result', 'i32'], clone(leaves), ['then', ['i32.eqz', ['call', '$__gc_end', ['local.get', mark], ['local.get', thresh]]]], ['else', ['i32.const', 0]]]
          : clone(leaves)]
        next = ['select', ['i32.const', -1], next, clone(leaves)]
      }
      return ['if', ['call', '$__gc_begin', floor, ['i32.const', logged ? 2 : 1]],
        ['then', ...marks, ['call', '$__gc_walk'], ...fwds, ['drop', ['call', '$__gc_move']],
          ['local.set', thresh, ['call', '$__gc_thresh', ['local.get', mark], ['global.get', '$__g_cost'], ['i32.const', cap - 1], ['local.get', thresh]]],
          ['global.set', win, ['i32.sub', ['local.get', thresh], ['local.get', mark]]]],
        ['else', ['local.set', thresh, next]]]
    }
    const locals = [], done = new Set()
    // the locals live at each site loop's top, before any site reads them
    const liveAt = new Map(), all = new Set([...params, ...f64Locals, ...raws.map(([n]) => n), ...cellSet])
    // A site loop's own test: the first \`br_if\` among its statements that
    // leaves it for an enclosing block, and that block, past which what is live
    // is what a compaction as the loop ends keeps. A site loop inside another
    // leaves what it made above the outer one's mark, which the outer one's
    // walks reach: only an outermost one has an end.
    const breakOf = new Map()
    const find = (n, scope, inSite) => {
      if (!Array.isArray(n)) return
      if (n[0] === 'block' && typeof n[1] === 'string') scope = new Map(scope).set(n[1], n)
      if (n[0] === 'loop' && own.labels.has(written(n[1]))) {
        liveAt.set(n, null)
        const t = n.slice(2).find(c => Array.isArray(c) && c[0] === 'br_if')
        if (!inSite && t && t.length === 3 && scope.has(t[1])) { breakOf.set(n, { block: scope.get(t[1]), test: t }); liveAt.set(scope.get(t[1]), null) }
        inSite = true
      }
      for (let i = 1; i < n.length; i++) find(n[i], scope, inSite)
    }
    find(fn, new Map(), false)
    let body = 1
    for (let i = 1; i < fn.length; i++) if (Array.isArray(fn[i]) && HEADER.has(fn[i][0])) body = i + 1
    liveSeq(['func', ...fn.slice(body)], NONE, new Map(), liveAt)
    const visit = (list, from) => {
      for (let i = from; i < list.length; i++) {
        const n = list[i]
        if (!Array.isArray(n)) continue
        const loopNode = n[0] === 'loop' && own.labels.has(written(n[1])) ? n
          : n[0] === 'block' && Array.isArray(n[2]) && n[2][0] === 'loop' && own.labels.has(written(n[2][1])) ? n[2] : null
        // a local that may name an element of an array carrying its schema inline, live at the loop, has
        // no header for the walk to read (publishLoopRewinds): the loop does not compact
        if (loopNode !== null && !done.has(loopNode) && !quietLoops?.has(loopNode)
          && !raws.some(([name, , , elem]) => elem && (liveAt.get(loopNode) ?? all).has(name))) {
          done.add(loopNode)
          const win = `$__g_win${id}`
          windows.push(win.slice(1))
          const mark = `$${MARK}lrc${id}`, thresh = `$${MARK}lrc${id}th`, out = `$${MARK}lrc${id}out`, again = `$${MARK}lrc${id}again`, exit = `$${MARK}lrc${id}exit`, ended = `$${MARK}lrc${id}end`, endBlock = `$${MARK}lrc${id}ends`
          id++
          locals.push(['local', mark, 'i32'], ['local', thresh, 'i32'])
          // The loop keeps no call of the kernel in its body (a call in a loop
          // keeps every load in it from leaving the loop): its top leaves for
          // the compaction past the threshold, and the loop around re-enters
          // it at the same iteration after. Its own label stays inside and its
          // break block, with whatever follows the loop in it, around.
          //   block $exit
          //     loop $again
          //       block $out  loop $L  (br_if $out past?) body…  end  (br $exit)  end
          //       compaction  (br $again)
          // and with an end, the loop's test leaves for a block in $out that sets
          // $end, and the compaction runs if the end is worth a walk, then leaves:
          //       block $out  block $ends  loop $L … (br_if $ends test) …  end  (br $exit)  end  ($end = 1)  end
          //       (if (!$end || __gc_end) compaction)  (br_if $brk $end)  (br $again)
          const top = liveAt.get(loopNode) ?? all
          // The loop's end: what it made since its last compaction stays below
          // whatever runs after it, a later loop's floor among them, which never
          // moves. Where the loop ends at its own test (its first \`br_if\` to an
          // enclosing block), the end leaves through the compaction and walks
          // where \`__gc_end\` finds it worth it (module/core/compact.js): only a
          // loop that compacted inside (its window past the slack) and drops
          // what it makes, not a builder keeping it. The walk is the iteration's
          // own, its roots what is live at the top, which holds at the test as
          // nothing walks between them; so what is live past the loop must be
          // live at the top or untouched by the loop (made before the mark,
          // which never moves), or the loop has no end walk.
          const { block: brk, test } = breakOf.get(loopNode) ?? {}
          const past = brk && liveAt.get(brk)
          const sets = past && localsWritten(loopNode)
          const ends = past && [...past].every(x => top.has(x) || !sets.has(x))
          if (ends) {
            locals.push(['local', ended, 'i32'])
            // the test keeps its shape (a later pass reads a loop's exit as a \`br_if\`), to a block of its own
            loopNode[loopNode.indexOf(test)] = ['br_if', endBlock, test[2]]
          }
          const leaves = leavingTest(loopNode)
          loopNode.splice(2, 0, ['br_if', out, ['i32.gt_u', ['global.get', '$__heap'], ['local.get', thresh]]])
          // (a loop whose iteration stores into heap blocks walks from the escape log too: its scope's, logScope)
          const walk = compaction(mark, thresh, win, top, leaves, ends, own.logs?.has(written(loopNode[1])))
          const around = ends
            ? ['block', exit, ['loop', again,
              ['block', out, ['block', endBlock, loopNode, ['br', exit]], ['local.set', ended, ['i32.const', 1]]],
              ['if', ['i32.or', ['i32.eqz', ['local.get', ended]], ['call', '$__gc_end', ['local.get', mark], ['local.get', thresh]]], ['then', walk]],
              ['br_if', brk[1], ['local.get', ended]],
              ['br', again]]]
            : ['block', exit, ['loop', again, ['block', out, loopNode, ['br', exit]], walk, ['br', again]]]
          if (n === loopNode) list[i] = around
          else n.splice(n.indexOf(loopNode), 1, around)
          // The entry: the mark, and the threshold the site's window past it:
          // the slack before the site's first walk, which is what the kernel's
          // rule gives before a walk (the pressure rule's own floor is the same),
          // then the window its last walk computed (`$__g_win`, a global the
          // site writes as it walks: the compaction's own state, which no frame
          // around the loop takes for a value it keeps, optimize/arena-rewind.js
          // GC_STATE), so a loop entered again goes on at the pace it had and
          // does not take its first walk again (`__gc_thresh`, a yield of 1 for
          // a threshold still a slack past the mark). A wrapped sum only asks a
          // compaction early, which sets the threshold properly. No store here:
          // a store to a global at the entry cost a parser five percent.
          const entry = [['local.set', mark, ['global.get', '$__heap']],
            ['local.set', thresh, ['i32.add', ['local.get', mark], ['global.get', win]]]]
          if (ends) entry.push(['local.set', ended, ['i32.const', 0]])
          list.splice(i, 0, ...entry)
          // past them, at the loop: the walk goes on with the statement after it (a second loop)
          i += entry.length
        }
        visit(n, 1)
      }
    }
    visit(fn, 1)
    if (!locals.length) continue
    fn.splice(body, 0, ...locals)
  }
  return windows
}
