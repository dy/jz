/**
 * Two lanes set side by side from one conversion of two scalars take the scalars, and are converted in the lanes.
 *
 *   (f64x2.replace_lane 1 (f64x2.splat (f64.promote_f32 A)) (f64.promote_f32 B))
 *   (f64x2.promote_low_f32x4 (f32x4.replace_lane 1 (f32x4.splat A) B))
 *
 * and alike for a word, signed or not. The lanes' conversion is the scalar's own, lane by lane: the same two numbers.
 *
 * A strip that reads what no lane can load converts words and singles in its lanes already (superword.js). A read that
 * may find no element is a Number to it, a word or a missing one; in the copy of the loop whose reads are proven in
 * range the bare conversion is left, so this runs on the code as it will run, after every copy is made. x64 pays for a
 * scalar widening inside a vector loop: bench/pixel.mjs's loop ran 5.0 ns a pixel so and 2.2 with the words packed
 * and the lanes converted (EPYC 9V45; 6.2 and 3.5 on a Xeon 6975P-C). On arm64 the two run alike.
 *
 * @module optimize/vectorize/pack-raw
 */
import { walkAst } from '../../ast.js'
import { isArr } from './node-utils.js'

// the scalar conversion → the lanes its operands pack into, the conversion of two such lanes
const CONV = {
  'f64.convert_i32_s': ['i32x4', 'f64x2.convert_low_i32x4_s'],
  'f64.convert_i32_u': ['i32x4', 'f64x2.convert_low_i32x4_u'],
  'f64.promote_f32': ['f32x4', 'f64x2.promote_low_f32x4'],
}
// The conversion a scalar value ends in: `(CONV A)`, or an unlabeled block whose value is one
// (a read behind its bound's test: statements, then the widened load).
const convOf = (v) => !isArr(v) ? null : CONV[v[0]] && v.length === 2 ? v[0]
  : v[0] === 'block' && isArr(v[1]) && v[1][0] === 'result' && v[1][1] === 'f64' && v.length > 2 ? convOf(v[v.length - 1]) : null
// That value with its conversion taken off: `A`, the block answering what it converted.
const bare = (v) => v[0] !== 'block' ? v[1] : ['block', ['result', CONV[convOf(v)][0].slice(0, 3)], ...v.slice(2, -1), bare(v[v.length - 1])]

/** Pack the scalars and convert the lanes, over every function of `module`. */
export function packRawLanes(module) {
  return walkAst(module, { exit: n => {
    if (n[0] !== 'f64x2.replace_lane' || n.length !== 4 || Number(n[1]) !== 1 || !isArr(n[2]) || n[2][0] !== 'f64x2.splat') return
    const conv = convOf(n[2][1])
    if (!conv || convOf(n[3]) !== conv) return
    const [raw, lanes] = CONV[conv]
    n.splice(0, 4, lanes, [`${raw}.replace_lane`, 1, [`${raw}.splat`, bare(n[2][1])], bare(n[3])])
  } })
}
