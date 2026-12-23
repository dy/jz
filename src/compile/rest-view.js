/**
 * The rest slot view. A closure's rest parameter that never escapes
 * (analyze-scans.js restViewAliases) is read straight from the closure ABI's
 * argument slots – `$__argc`, `$__a0..$__a{W-1}`, and the spread call's
 * spill array past them – instead of an array packed at every entry.
 * `rest.length` is the argument count past the fixed parameters; `rest[i]`
 * is the slot when `i` is in range and undefined otherwise, as on an array.
 * A `for…of` alias reads the same view. The view record lives on the frame
 * (`ctx.func.restView`, name → view) for the `.`/`[]` emitters.
 *
 * @module compile/rest-view
 */
import { ctx, declGlobal } from '../ctx.js'
import { typed, tempI32, undefExpr } from '../ir.js'
import { idx as emitIndex } from '../bridge.js'
import { intLiteralValue } from '../static.js'

/** `rest.length`. */
export const restViewLength = (view) => typed(['f64.convert_i32_s', ['local.get', `$${view.len}`]], 'f64')

// Only a spread call passes more arguments than the inline slots hold
// (module/function.js: it publishes its array's offset in $__closure_spill).
const spilled = () => ctx.closure.spread !== false

/** The count of a rest, in the local `len`: what a call passes past `fixedN` parameters. */
export const countRest = (len, fixedN) => ['local.set', `$${len}`,
  ['select', ['i32.sub', ['local.get', '$__argc'], ['i32.const', fixedN]], ['i32.const', 0], ['i32.gt_s', ['local.get', '$__argc'], ['i32.const', fixedN]]]]

/** The rest packed into an array: what follows `fixedN` parameters of a call through the closure ABI of
 *  `W` slots, its count in the local `len`, the array's offset in `off`. A spread call's arguments past the
 *  slots are read off its own array, for a rest as long as the call is. */
export function packRest(len, off, fixedN, W) {
  const slots = W - fixedN, out = [countRest(len, fixedN),
    ['local.set', `$${off}`, ['call', '$__alloc_hdr', ['local.get', `$${len}`], ['local.get', `$${len}`]]]]
  for (let i = 0; i < slots; i++) out.push(['if', ['i32.gt_s', ['local.get', `$${len}`], ['i32.const', i]],
    ['then', ['f64.store', ['i32.add', ['local.get', `$${off}`], ['i32.const', i * 8]], ['local.get', `$__a${fixedN + i}`]]]])
  if (!spilled()) return out
  declGlobal('__closure_spill', 'i32')
  out.push(['if', ['i32.gt_s', ['local.get', `$${len}`], ['i32.const', slots]],
    ['then', ['memory.copy', ['i32.add', ['local.get', `$${off}`], ['i32.const', slots * 8]],
      ['i32.add', ['global.get', '$__closure_spill'], ['i32.const', W * 8]],
      ['i32.shl', ['i32.sub', ['local.get', `$${len}`], ['i32.const', slots]], ['i32.const', 3]]]]])
  return out
}

// The spill array's offset, taken at entry once a read names it (closure-emit.js).
const spillIR = (view) => { view.spillUsed = true; return ['local.get', `$${view.spill}`] }

/** `rest[idx]`: a literal index reads its slot behind one bound check; a
 *  dynamic index selects among the inline slots and loads the spill past them. */
export function restViewRead(view, idx) {
  const k = intLiteralValue(idx)
  if (k != null) {
    if (k < 0 || (k >= view.slots && !spilled())) return undefExpr()
    const slot = k < view.slots
      ? ['local.get', `$__a${view.fixedN + k}`]
      : ['f64.load', ['i32.add', spillIR(view), ['i32.const', (view.fixedN + k) * 8]]]
    return typed(['if', ['result', 'f64'],
      ['i32.gt_s', ['local.get', `$${view.len}`], ['i32.const', k]],
      ['then', slot],
      ['else', undefExpr()]], 'f64')
  }
  const i = tempI32('ri')
  let inline = ['local.get', `$__a${view.fixedN + view.slots - 1}`]
  for (let j = view.slots - 2; j >= 0; j--)
    inline = ['select', ['local.get', `$__a${view.fixedN + j}`], inline, ['i32.eq', ['local.get', `$${i}`], ['i32.const', j]]]
  const read = !spilled() ? inline : ['if', ['result', 'f64'],
    ['i32.lt_u', ['local.get', `$${i}`], ['i32.const', view.slots]],
    ['then', inline],
    ['else', ['f64.load', ['i32.add', spillIR(view),
      ['i32.shl', ['i32.add', ['local.get', `$${i}`], ['i32.const', view.fixedN]], ['i32.const', 3]]]]]]
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${i}`, emitIndex(idx)],
    ['if', ['result', 'f64'],
      ['i32.lt_u', ['local.get', `$${i}`], ['local.get', `$${view.len}`]],
      ['then', read],
      ['else', undefExpr()]]], 'f64')
}
