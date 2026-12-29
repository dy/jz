import { nodeEqual as exprEq } from '../../ast.js'
import { isI32Const, isLocalGet } from './addr-model.js'
import { isArr, isSplatConst } from './node-utils.js'

export function matchCanonSelect(sel, laneType) {
  if (!isArr(sel) || sel[0] !== 'select') return null
  const C = sel[1], val = sel[2], cond = sel[3]
  // f32 lane: jz computes the value in f64, so `Math.min/max` (and any NaN-canon'd
  // f32 result) emit the canon with `f64.ne` + an f64 NaN const. Accept that
  // alongside the native f32 form.
  const f64Canon = laneType === 'f32' && isArr(C) && C[0] === 'f64.const' && isArr(cond) && cond[0] === 'f64.ne'
  if (!f64Canon) {
    const neOp = laneType === 'f32' ? 'f32.ne' : 'f64.ne'
    if (!isSplatConst(C, laneType + '.const')) return null
    if (!(isArr(cond) && cond[0] === neOp)) return null
  }
  if (!(exprEq(cond[1], val) && exprEq(cond[2], val))) return null
  return { val, C }
}

// Replace every `(local.tee N v)` with `(local.get N)` so a value that tee's its
// address in one place (the comparison) and reloads it in another (the chosen branch)
// compares structurally equal. Used only for matching — emission keeps the tee.
export function normTee(n) {
  if (!isArr(n)) return n
  if (n[0] === 'local.tee' && n.length === 3) return ['local.get', n[1]]
  return n.map(normTee)
}

/** The word whose magnitude a signed test chooses, `x` where it is not negative and `0 - x`
 *  where it is, a `select` or an `if`: the operand run first, whose tee the others may read.
 *  Null for any other choice. */
export function matchMagnitude(e) {
  if (!isArr(e)) return null
  const picks = e[0] === 'select' && e.length === 4, only = (n, op) => isArr(n) && n[0] === op && n.length === 2 ? n[1] : null
  if (!picks && (e[0] !== 'if' || e.length !== 5 || e[1]?.[1] !== 'i32')) return null
  const [a, b, c] = picks ? [e[1], e[2], e[3]] : [only(e[3], 'then'), only(e[4], 'else'), e[2]]
  const zero = n => isI32Const(n) && n[1] === 0
  if (!isArr(c) || c.length !== 3 || !zero(c[2])) return null
  const over = c[0] === 'i32.ge_s' || c[0] === 'i32.gt_s'
  if (!over && c[0] !== 'i32.lt_s' && c[0] !== 'i32.le_s') return null
  const [x, less] = over ? [a, b] : [b, a]
  if (!x || !isArr(less) || less[0] !== 'i32.sub' || less.length !== 3 || !zero(less[1])) return null
  const run = picks ? over ? [x, less[2], c[1]] : [less[2], x, c[1]] : [c[1], x, less[2]]
  const name = isArr(run[0]) && run[0][0] === 'local.tee' ? run[0][1] : null
  return run.slice(1).every(n => name ? isLocalGet(n, name) : exprEq(n, run[0])) ? run[0] : null
}
