/**
 * The calls a loop makes are spliced where the engine's inliner cannot reach
 * them (speed tier); a function of a few instructions joins every caller only
 * where `max` asks.
 *
 * V8 runs a module's functions as baseline code until each has run long
 * enough on its own: its optimizing compiler inlines a small callee, its
 * baseline compiler never does. There every call enters a frame through a
 * setup stub, stores the callee's locals' zeros and checks its tier-up budget
 * at the return, work a tag test or a pointer box (`__mkptr_1_0_d`, one `or`)
 * does not approach. A compiler module or a parser makes a call for every
 * few dozen instructions, most of them to such helpers, and runs as baseline
 * code for most of a short run: watr makes 12,000 calls a module it assembles,
 * and on an EPYC 7763 the frame setup stub alone took 8.5% of the samples in
 * its code (perf, main thread). `max` splices such a helper into every caller,
 * and was the speed tier's at 16 nodes until the splice was timed on code that
 * runs long enough to be optimized. There the engine inlines by how often a
 * call ran, within the budget below, and the splice spends that budget for
 * it: a copy at every site, the ones that never run among them, and the small
 * functions gone from the module's share. A recursive builder of 1,305 wire
 * bytes came to 1,520, with room for 152 more where it had 411, and V8 inlined
 * two of its callees where it had inlined eight, a pointer's box and the
 * frame's test of its result refused at 3,086 calls each
 * (`--trace-wasm-inlining`: "not enough inlining budget"): 1.45 times its time
 * on an M4, a sieve's loops 1.2 times theirs. Over the 44 bench cases whose
 * builds the bound changes the two forms time alike (geomean 1.002 of six
 * paired rounds each, 1.003 at the first pass; without the splice fabrik 1.04,
 * fftplan 1.03 and watr 1.02, stringify and decode-alac 0.97), and the builds
 * without it are 108 KB smaller in all. So `max` is 0 unless `tinyNodes` sets
 * it, and a helper of a few instructions is the engine's to inline.
 *
 * A call the program's own loop makes runs as often as the loop, and V8's
 * optimizing compiler, which inlines, does so within a budget its caller's
 * size sets, scaled by the module's share of functions under 50 bytes (read
 * as what its toolchain left to inline). At a jz module's share (7-29%) V8 14
 * takes the floor: the caller may grow by its own size, and past 640 wire
 * bytes by a tenth (the smaller of twice its bytes and the larger of 700 and
 * 1.1 times them). A loop formatting a record calls a digit count, a
 * conversion, a string's length and copy; its kernel of 738 bytes had room
 * for one of them, every other a call per record (strbuild: 14% of its time).
 * An engine without an inliner never splices at all. There the compiler
 * splices: a call takes the larger bound `loop` (watr's own, 90 nodes) where
 * the innermost loop around it, in a `user` function, makes it on every
 * iteration (outside the arms of an `if` within the loop) and calls nothing
 * but the runtime (no function of the program, no import, no indirect call).
 * Such a loop is a kernel whose work is the runtime it calls; a loop that
 * calls the program spends its time there, and an arm may run once in many
 * iterations (a loop's compaction runs once per 64 KiB it keeps, forwarding
 * every root: webaudio's speed build grew 38% when those joined). The sites
 * call a copy of the callee the inliner dissolves into them alone; every
 * other caller keeps the call.
 *
 * The callee qualifies by size alone: at most `max` instruction nodes (or
 * `loop`, at a loop's call), no loop (a loop is work enough to pay its call).
 * watr's inliner does the splice and its own checks (named locals, one
 * result, no recursion, no tail call, no reference other than a direct call);
 * `pin` keeps the functions the other passes need whole. After the splices
 * the touched callers propagate the arguments into the bodies, as watr's own
 * inlining round does.
 *
 * A math kernel (sin, acos, exp, ...: optimize/pure-funcs.js) is past that
 * bound and past what the engine takes into a loop: three's `slerpFlat`, an
 * acos and three sines in an arm of its loop, makes a kernel loop of 1046
 * bytes, which V8 grows by 104 at most, while a sine is 282 bytes and an acos
 * 578. Each call of one that such a loop makes, in an arm of an `if` within it
 * too, takes a copy of its own (`kernel` instruction nodes at most), which
 * watr's single-caller inliner dissolves into the site, while the caller stays
 * within `IR_FULL` (src/growth.js) with the copies. The kernel's own work is
 * the loop's where the arm runs; a kernel the vectorizer lifted is a call no
 * more, so its pin (the scalar transcendentals it reads by name) no longer
 * holds here. A two-wide kernel stays a call: past its vector fast path it
 * calls the scalar one for each lane, and a copy of it would carry those calls.
 *
 * @module optimize/inline-tiny
 */
import { inline, inlineOnce, propagate, mergeBlocks, vacuum, coalesceLocals } from 'watr/optimize'
import { mathKernel } from './effects.js'
import { IR_FULL, irSize } from '../growth.js'

const isArr = Array.isArray
const HEAD = new Set(['export', 'import', 'type', 'param', 'result', 'local'])

const bodyStart = (fn) => {
  let i = typeof fn[1] === 'string' ? 2 : 1
  while (i < fn.length && isArr(fn[i]) && HEAD.has(fn[i][0])) i++
  return i
}

/** Instruction nodes of a body, or Infinity past `max` or at a loop. */
const tinySize = (fn, max) => {
  let n = 0
  const walk = (x) => {
    if (!isArr(x) || n > max) return
    if (x[0] === 'loop') { n = Infinity; return }
    n++
    for (let i = 1; i < x.length; i++) walk(x[i])
  }
  for (let i = bodyStart(fn); i < fn.length && n <= max; i++) walk(fn[i])
  return n
}

const copy = (x) => isArr(x) ? x.map(copy) : x
const exported = (fn) => fn.some(x => isArr(x) && x[0] === 'export')
const calls = (x, name) => isArr(x) && (x[0] === 'call' && x[1] === name || x.some(c => calls(c, name)))
const funcs = (module) => module.filter(n => isArr(n) && n[0] === 'func' && typeof n[1] === 'string')
const drop = (module, which) => { for (let i = module.length - 1; i >= 0; i--) if (isArr(module[i]) && module[i][0] === 'func' && which(module[i])) module.splice(i, 1) }

/** Rename the target of every call `names` maps, in the bodies of `fns`, in place. */
const retarget = (fns, names) => {
  const walk = (x) => {
    if (!isArr(x)) return
    if (x[0] === 'call' && names.has(x[1])) x[1] = names.get(x[1])
    for (let i = 1; i < x.length; i++) walk(x[i])
  }
  for (const n of fns) for (let i = bodyStart(n); i < n.length; i++) walk(n[i])
}

const INDIRECT = new Set(['call_indirect', 'return_call_indirect', 'call_ref', 'return_call_ref'])

/** Whether code calls only the `runtime`: no function of the program, no import, no indirect call. */
const runtimeOnly = (x, runtime) => {
  if (!isArr(x)) return true
  if (INDIRECT.has(x[0]) || (x[0] === 'call' || x[0] === 'return_call') && !runtime(x[1])) return false
  for (let i = 1; i < x.length; i++) if (!runtimeOnly(x[i], runtime)) return false
  return true
}

/** Point each call to a function `warm` maps that the innermost loop around it makes on every
 *  iteration (outside the arms of an `if` within it), where that loop calls only the `runtime`, at
 *  the copy `warm` names, in the bodies of `fns`, in place: the copies now called. */
const leafLoopSites = (fns, warm, runtime) => {
  const called = new Set()
  const walk = (x, hot) => {
    if (!isArr(x)) return
    if (x[0] === 'loop') hot = runtimeOnly(x, runtime)
    else if (x[0] === 'then' || x[0] === 'else') hot = false
    if (hot && x[0] === 'call' && warm.has(x[1])) { x[1] = warm.get(x[1]); called.add(x[1]) }
    for (let i = 1; i < x.length; i++) walk(x[i], hot)
  }
  for (const n of fns) for (let i = bodyStart(n); i < n.length; i++) walk(n[i], false)
  return called
}

// (a two-wide kernel the vectorizer lifted calls the scalar one per lane where its fast path ends)
const scalar = (fn) => !fn.some(d => isArr(d) && (d[0] === 'param' || d[0] === 'result') && d.includes('v128'))

/** Splice each call of a math kernel of at most `bound` instruction nodes that a loop of a `user`
 *  function makes, where that loop calls only the runtime, through a copy of its own: the
 *  functions spliced into, which their caller's propagation then reads. */
const spliceKernels = (module, bound, user) => {
  const byName = new Map(funcs(module).map(n => [n[1], n]))
  const copies = [], spliced = [], made = new Set()
  // (a site already pointed at its copy is the kernel's: a loop around it still calls the runtime alone)
  const runtime = name => byName.has(name) && !user(name) || made.has(name)
  const fits = new Map()
  const kernel = (name) => {
    if (!fits.has(name)) {
      const fn = byName.get(name)
      fits.set(name, !!fn && mathKernel(name) && scalar(fn) && !exported(fn) && !calls(fn, name) && tinySize(fn, bound) <= bound)
    }
    return fits.get(name)
  }
  let k = 0
  for (const fn of funcs(module)) {
    if (!user(fn[1])) continue
    let room = IR_FULL - irSize(fn)
    const before = copies.length
    const walk = (x, hot) => {
      if (!isArr(x)) return
      if (x[0] === 'loop') hot = runtimeOnly(x, runtime)
      if (hot && x[0] === 'call' && kernel(x[1])) {
        const body = byName.get(x[1]), size = irSize(body)
        if (size <= room) {
          room -= size
          const name = `${x[1]}$at${k++}`
          copies.push(['func', name, ...copy(body.slice(2))])
          made.add(name)
          x[1] = name
        }
      }
      for (let i = 1; i < x.length; i++) walk(x[i], hot)
    }
    for (let i = bodyStart(fn); i < fn.length; i++) walk(fn[i], false)
    if (copies.length > before) spliced.push(fn)
  }
  if (!copies.length) return spliced
  const names = new Map(copies.map(c => [c[1], c[1].slice(0, c[1].lastIndexOf('$at'))]))
  module.push(...copies)
  // (every function but the copies keeps its body: the single-caller inliner takes only them,
  // sixteen a call, so it is called until none is left or a round lifts none)
  const pin = new Set(funcs(module).map(n => n[1]).filter(n => !names.has(n)))
  const left = () => funcs(module).filter(n => names.has(n[1])).length
  for (let n = left(), was = Infinity; n > 0 && n < was; was = n, n = left()) inlineOnce(module, { pin })
  // (a copy the inliner could not lift goes: its site calls the kernel again)
  drop(module, n => names.has(n[1]))
  retarget(funcs(module), names)
  return spliced
}

/** Splice every function of at most `max` instruction nodes into its callers, one of at most
 *  `loop` into the calls a loop of a `user` function makes where that loop calls only the
 *  runtime, and a math kernel of at most `kernel` into each call such a loop makes, in place. */
export function inlineTiny(module, { pin = [], max = 16, loop = max, kernel = 0, user = () => true } = {}) {
  if (!isArr(module) || module[0] !== 'module') return module
  const kernelSites = kernel > 0 ? spliceKernels(module, kernel, user) : []
  const pins = new Set(pin)
  const fns = funcs(module)
  // (a function a body names by `ref.func` is a value: watr's inliner counts only its calls)
  const refs = (x) => { if (!isArr(x)) return; if (x[0] === 'ref.func' && typeof x[1] === 'string') pins.add(x[1]); for (let i = 1; i < x.length; i++) refs(x[i]) }
  for (const n of fns) refs(n)
  let tiny = 0
  const warm = new Map()   // name → its loop copy's name
  for (const n of fns) {
    const size = tinySize(n, Math.max(max, loop))
    if (size <= max) { tiny++; continue }
    // (one calling itself would splice a level of itself)
    if (size <= loop && !pins.has(n[1]) && !exported(n) && !calls(n, n[1])) warm.set(n[1], `${n[1]}$loop`)
    pins.add(n[1])
  }
  if (warm.size) {
    const defined = new Set(fns.map(n => n[1]))
    // (a copy's name is this pass's own: its callers are the sites just pointed at it. Asked of each
    // function for each candidate, the compiler's own build, 16,887 functions and 4,189 candidates,
    // spent 23 of its 50 minutes here)
    const called = leafLoopSites(fns.filter(n => user(n[1])), warm, name => defined.has(name) && !user(name))
    for (const n of fns) if (called.has(warm.get(n[1]))) { module.push(['func', warm.get(n[1]), ...copy(n.slice(2))]); tiny++ }
    for (const name of [...warm.keys()]) if (!called.has(warm.get(name))) warm.delete(name)
  }
  if (!tiny) {
    if (kernelSites.length) { for (const f of kernelSites) propagate(f); coalesceLocals(vacuum(mergeBlocks(module))) }
    return module
  }
  // watr's inliner takes one callee a round, sixteen rounds a call: call it until no
  // candidate remains (a callee it could not splice everywhere stays and stops being picked)
  const touched = new Set()
  for (let left = tiny; left > 0; left -= 16) {
    const count = module.length, reached = touched.size
    inline(module, { pin: pins, touched })
    if (module.length === count && touched.size === reached) break
  }
  if (warm.size) {
    // (a copy the inliner could not lift goes: its sites call the function again)
    const back = new Map([...warm].map(([name, copied]) => [copied, name]))
    drop(module, n => back.has(n[1]))
    retarget(funcs(module), back)
    // (a function only loops called goes with its last call)
    const named = new Set()
    const names = (x) => { for (let i = 1; i < x.length; i++) isArr(x[i]) ? names(x[i]) : warm.has(x[i]) && named.add(x[i]) }
    for (const n of module) if (isArr(n)) names(n[0] === 'func' ? n.slice(1) : n)
    drop(module, n => warm.has(n[1]) && !named.has(n[1]))
  }
  for (const f of kernelSites) touched.add(f)
  if (!touched.size) return module
  for (const f of touched) propagate(f)
  coalesceLocals(vacuum(mergeBlocks(module)))
  return module
}
