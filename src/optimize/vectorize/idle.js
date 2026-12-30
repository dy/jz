// The passes that do nothing: a loop that acts only where something it reads says so.
//
//   for (let x = 1; x < w; x++) if (bmp[r + x] === 1 && !seen[r + x]) trace(…)
//   while (i < n && text[i] !== mark) i++
//
// No lanes hold what such a pass does: it calls, loops, stores what a later pass reads, leaves. They hold what it asks.
// Up to the first pass of a strip that acts, none has changed anything, so each of those asked what the lanes ask
// all at once, of the same memory and the same locals. A strip where no pass acts is stepped over; the first that
// acts ends the strips, and the loop as written runs from that pass to the strip's end, where the strips open
// again. Nothing it does is moved, repeated or guessed.
//
//   (loop $again
//     strips, left where a pass acts
//     $stop = that strip's end, or a word the counter never comes to
//     the loop as written, which leaves at $stop too
//     (br_if $again (i32.eq i $stop)))
//
// `askingOf` writes the pass that asks: the loop's own statements, a flag set in place of all that acts.
import { walkAst } from '../../ast.js'
import { mathKernel } from '../effects.js'
import { constNum, isI32Const, isLocalGet, laneAccess } from './addr-model.js'
import { rare } from './cost-model.js'
import { PURE } from './hoist-splats.js'
import { LOAD_OPS, PPC_CALL2, STORE_OPS } from './lane-tables.js'
import { isArr } from './node-utils.js'

const LEAVES = new Set(['return', 'return_call', 'return_call_indirect', 'return_call_ref', 'unreachable', 'throw', 'rethrow'])
const ACTS = new Set([...LEAVES, 'loop', 'global.set', 'call_indirect', 'call_ref', 'br_table', 'try', 'try_table'])
const registers = (n) => !isArr(n) || (n[0].startsWith('local.') || PURE.test(n[0]) || n[0] === 'select' || n[0] === 'global.get') && n.every((c, i) => !i || registers(c))
// (a loop of a condition's own the lanes ask nothing of: its trips are more than what the strips would step over)
const loops = (n) => isArr(n) && (n[0] === 'loop' || n.some(loops))
const goes = (n, label) => isArr(n) && ((n[0] === 'br' || n[0] === 'br_if') && n[1] === label || n.some(c => goes(c, label)))
const reads = (n) => isArr(n) && (!!LOAD_OPS[n[0]] || n.some(reads))
/** 1 where the condition `c` holds for an element in its array, -1 where it does not, 0 where it asks another thing:
 *  a length, unlike a limit of the source's own, is compared without its sign, and is no constant. */
const within = (c) => c[0] === 'i32.eqz' && isArr(c[1]) ? -within(c[1]) : (c[0] === 'i32.lt_u' || c[0] === 'i32.ge_u') && !isI32Const(c[2]) && c[2][0] !== 'global.get' ? c[0] === 'i32.lt_u' ? 1 : -1 : 0

/**
 * The statements `body` of a pass as what it asks before it acts: `{ list, last, works }`, `hit` set where a pass may act.
 * It may act more seldom than it says (a part of a condition the lanes cannot hold is left out), never more often.
 * Null where a pass acts whatever it finds, or wherever the element it stores is in its array, or an act is a value of registers alone: the loop as written chooses it
 * without a branch, and a strip that asks costs more than one that acts. `last`: a local read past the loop every pass
 * sets, which the last one leaves; `works`: some act does not leave the loop; `parts`: some condition has several, of
 * which `first` asks the first alone. `outside`: the locals read past the loop; `pure`: the functions a call of one
 * is replaced by its value.
 */
export function askingOf(body, hit, outside, pure, first = false) {
  // A local a later pass or the code past the loop reads: to set it is to act, unless every pass does
  const kept = new Map(), always = new Set()
  for (const s of body) walkAst(s, { enter: n => { if ((n[0] === 'local.set' || n[0] === 'local.tee') && !kept.has(n[1])) kept.set(n[1], laneAccess(body, n[1], outside)) } })
  const sure = (list) => {
    for (const n of list) {
      if (!isArr(n)) continue
      if (n[0] === 'then' || n[0] === 'else' || n[0] === 'loop') continue
      if (n[0] === 'local.set' || n[0] === 'local.tee') always.add(n[1])
      const label = n[0] === 'block' && typeof n[1] === 'string' ? n[1] : null, out = label ? n.findIndex(c => isArr(c) && goes(c, label)) : -1
      sure(out < 0 ? n : n.slice(0, out))
    }
  }
  sure(body)
  for (const [name, access] of kept) if (access === 'read' && always.has(name)) return null
  const carries = (name) => { const access = kept.get(name); return access === 'read' || access === 'liveout' && !always.has(name) }
  const acts = (n, own = []) => {
    if (!isArr(n)) return false
    const op = n[0]
    if (typeof op !== 'string') return n.some(c => acts(c, own))
    if (ACTS.has(op) || STORE_OPS[op] || op.includes('.store') || op.startsWith('memory.') && op !== 'memory.size') return true
    if (op === 'call' && (!pure?.has(n[1]) || loops(pure.get(n[1]))) && !PPC_CALL2[n[1]] && n[1] !== '$__to_int32' && !mathKernel(n[1])) return true
    if ((op === 'br' || op === 'br_if') && !own.includes(n[1])) return true
    if ((op === 'local.set' || op === 'local.tee') && carries(n[1])) return true
    const within = op === 'block' && typeof n[1] === 'string' ? [...own, n[1]] : own
    return n.some(c => acts(c, within))
  }
  let works = false, parts = false, light = false
  const flag = () => ['local.set', hit, ['i32.const', 1]], flags = (list) => list.some(x => isArr(x) && x[0] === 'local.set' && x[1] === hit)
  // What the condition `c` holds only where it does, and whether that is the whole of it; null where the lanes hold no part
  const part = (c) => {
    const both = c[0] === 'if' && c.length === 5 && c[1][0] === 'result' && c[3].length === 2 && c[4].length === 2
      && (isI32Const(c[4][1]) && constNum(c[4][1]) === 0 || c[2][0] === 'local.tee' && isLocalGet(c[4][1], c[2][1]))
    parts ||= both
    if (!acts(c) && !(first && both)) return { c, whole: true }
    if (!both || acts(c[2])) return null
    if (first) return { c: part(c[2]).c, whole: false }
    const b = part(c[3][1])
    return { c: b ? ['if', c[1], c[2], ['then', b.c], c[4]] : c[2], whole: false }
  }
  // An arm that acts: what it asks in turn, or the flag alone
  const arm = (list, label, whole) => {
    const end = list.findLast(isArr), leaving = isArr(end) && (LEAVES.has(end[0]) || end[0] === 'br' && end[1] !== label)
    if (!leaving) { works = true; if (list.every(registers)) light = true }
    return (whole ? ask(list, label) : null) ?? [flag()]
  }
  /** The statements `list` as they ask, a branch to `label` the end of them; null where they act whatever they find. */
  const ask = (list, label) => {
    const out = []
    for (let i = 0; i < list.length; i++) {
      const s = list[i], rest = list.slice(i + 1)
      if (!isArr(s)) { out.push(s); continue }
      // What stands past a branch to the end is the other arm of its condition
      const end = s[0] === 'if' && s[1][0] !== 'result' && isArr(s[2]) && s[2][0] === 'then' ? s[2].at(-1) : null
      const skips = label && (s[0] === 'br_if' && s[1] === label && s.length === 3 ? { c: s[2], own: [], other: rest } : isArr(end) && end[0] === 'br' && end[1] === label && end.length === 2 ? { c: s[1], own: s[2].slice(1, -1), other: [...(s[3]?.slice(1) ?? []), ...rest] } : null)
      if (skips) {
        const p = part(skips.c)
        if (!p) return null
        const own = !p.whole || acts(['then', ...skips.own]) ? arm(skips.own, null, p.whole) : skips.own
        const other = acts(['else', ...skips.other], [label]) ? arm(skips.other, label, true) : skips.other, way = within(p.c)
        if (way && flags(way > 0 ? own : other)) return null
        out.push(['if', p.c, ['then', ...own], ['else', ...other]])
        return out
      }
      if (s[0] === 'br' && s[1] === label) return out
      if (!acts(s)) { out.push(s); continue }
      if (s[0] === 'block' && s[1]?.[0] !== 'result') {
        const own = typeof s[1] === 'string' ? s[1] : null, inner = ask(s.slice(own ? 2 : 1), own)
        if (!inner) return null
        if (!rest.some(reads)) { out.push(...inner); continue }
        // (past a pass that acted nothing says its reads are in their arrays)
        return null
      }
      const leaves = s[0] === 'br_if' && s.length === 3
      if (!leaves && !(s[0] === 'if' && s[1][0] !== 'result')) return null
      const p = part(leaves ? s[2] : s[1])
      if (!p) return null
      const [yes, no] = leaves ? [[['br', s[1]]], []] : [s[2]?.slice(1) ?? [], s[3]?.slice(1) ?? []]
      if (!leaves && s[2][0] !== 'then') return null
      const past = rest.some(reads), sides = [yes, no].map(own => acts(['then', ...own]) ? arm(own, null, p.whole && !past) : own)
      if (!p.whole) sides[0] = [flag()]
      const sure = sides.map(flags), way = within(p.c)
      if (sure[0] && sure[1] || way && sure[way > 0 ? 0 : 1]) return null
      if (!past) { out.push(['if', p.c, ['then', ...sides[0]], ['else', ...sides[1]]]); continue }
      // What the pass reads past here it reads where it did not act: an act before may be what keeps it in its array
      const on = ask(rest, label)
      if (!on) return null
      sides[sure[0] ? 1 : 0].push(...on)
      out.push(['if', p.c, ['then', ...sides[0]], ['else', ...sides[1]]])
      return out
    }
    return out
  }
  if (!acts(['then', ...body])) return null
  const list = ask(body, null)
  return list && !light ? { list, parts, last: [...kept].some(([name, access]) => access === 'liveout' && always.has(name)), works } : null
}

/** The arms of `body` that leave the loop: no pass of a strip that is stepped over takes one, and one pass of the loop at most. */
export const partings = (body) => {
  const own = new Set()
  for (const s of body) walkAst(s, { enter: n => { if ((n[0] === 'block' || n[0] === 'loop') && typeof n[1] === 'string') own.add(n[1]) } })
  for (const s of body) walkAst(s, { enter: n => {
    if (n[0] === 'loop') return false
    if (n[0] !== 'then' && n[0] !== 'else') return
    const end = n.at(-1)
    if (isArr(end) && (LEAVES.has(end[0]) || end[0] === 'br' && !own.has(end[1]))) rare.add(n)
  } })
}
