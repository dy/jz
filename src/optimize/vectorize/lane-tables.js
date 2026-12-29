
// Narrow loads/stores (i32.load8_u etc.) define i8 / i16 lane types — values
// computed in i32 then truncated by store{8,16}, which matches i{8,16}xN wrap
// semantics exactly.
export const LOAD_OPS = {
  'i32.load8_u': 'i8',  'i32.load8_s': 'i8',
  'i32.load16_u': 'i16','i32.load16_s': 'i16',
  'i32.load': 'i32', 'i64.load': 'i64', 'f32.load': 'f32', 'f64.load': 'f64',
}
export const STORE_OPS = {
  'i32.store8': 'i8', 'i32.store16': 'i16',
  'i32.store': 'i32', 'i64.store': 'i64', 'f32.store': 'f32', 'f64.store': 'f64',
}

/** A float operator → itself two lanes wide, which answers each as the scalar does. */
export const F64_LANES = new Map(['add', 'sub', 'mul', 'div', 'min', 'max', 'neg', 'abs', 'sqrt', 'floor', 'ceil', 'trunc', 'nearest'].map(f => ['f64.' + f, 'f64x2.' + f]))

// Math.sin/cos lower to `call $math.{sin,cos}`; their f64x2 mirrors $math.sin2/$math.cos2
// (module/math/simd.js: the same reduction and kernels, two lanes wide) are BIT-EXACT per lane
// to the scalar kernel, so the lift calls the *2 helper straight away.
// NOTE: scalar targets here must be kept out of watr's single-caller inlining — jz passes these
// keys (SIMD_PINNED, below) as watOptimize's `pin` list, else the call node is gone before this lift runs.
export const PPC_CALL2 = {
  '$math.sin': '$math.sin2', '$math.cos': '$math.cos2',
  '$math.pow': '$math.pow2',   // 2-arg; the two-wide kernel, bit-exact with the scalar path (module/math/simd.js)
  '$math.pow_b': '$math.pow_b_v',   // a constant base's pow (y, base, log split): the two-wide exponential, bit-exact
  '$math.atan2': '$math.atan2_2', '$math.hypot': '$math.hypot_2',   // 2-arg; bit-exact extract/repack
  '$math.cbrt': '$math.cbrt_v', '$math.pow_fifths': '$math.pow_fifths_v',   // per-lane scalar repack
  '$math.sign': '$math.sign_v', '$__rem': '$__rem_v',   // a select of the lane's own answers; the remainder's two inline answers, a lane past them scalar
  '$math.pow_fold': '$math.pow_fold_v',   // 2-arg (x, c); only reachable under optimize.crPow — see module/math.js
  // log/exp/exp2: TRUE f64x2 polys — both lanes one evaluation (≈2×, beats V8 native log). Bit-exact
  // via hot-path-vectorized + scalar-edge-fallback ($math.log_v/exp_v/exp2_v, module/math.js).
  '$math.log': '$math.log_v', '$math.exp': '$math.exp_v', '$math.exp2': '$math.exp2_v',
}

// Transcendentals the auto-vectorizer bridges to f64x2 mirrors — BOTH the scalar sources (kept
// intact in the vectorized loop's scalar tail) AND the f64x2 mirrors themselves (the calls the
// SIMD path emits). jz passes this to watOptimize's `pin` option so watr's inliner dissolves
// NEITHER: the scalar tail keeps calling `$math.cbrt` and the SIMD body keeps calling
// `$math.cbrt_v` (inlining the small per-lane repack mirror would erase the vectorized call the
// lift produced). The protection policy lives here in jz, not hardcoded in watr.
// `$math.sign` and `$__rem` are small enough that splicing them into their callers pays where
// no lane loop calls them (the size tier, a remainder outside a loop): they stay calls only
// where the lane vectorizer runs (LANE_PINS, watr-tail.js resolveWatrOpts).
export const LANE_PINS = ['$math.sign', '$__rem']
export const SIMD_PINNED = [...new Set([...Object.keys(PPC_CALL2), ...Object.values(PPC_CALL2)])].filter(n => !LANE_PINS.includes(n))
