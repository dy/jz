/**
 * How many floating-point values a loop may keep in registers.
 *
 * A Number a loop carries (a filter's state) or holds unchanged (a coefficient
 * read before it) is live from the loop's head to its end. Where more are live
 * than the engine has registers, V8 spills to fit, and its allocator spills the
 * values the loop carries as readily as the ones it only reads: each spilled
 * carried value is a store and a reload on the chain every iteration waits on
 * (sosfilter's eight sections held 40 coefficients beside 16 carried values: 64
 * spill moves an iteration on arm64, where the loop then ran 1.16× the one that
 * read the coefficients where it used them). A value the loop only reads costs
 * a load where it is used, off every chain. So a pass that would hold such
 * values for a loop holds them while all fit, and otherwise the ones read most,
 * as many as leave room; the rest are read where the loop reads them.
 *
 * The registers are the engine's with the fewest: V8 allocates xmm0-xmm14 on
 * x64 (xmm15 is its scratch; src/codegen/x64/register-x64.h, V8 14.1) and
 * d0-d14, d16-d28 on arm64. One module runs on both, so the x64 count binds.
 * Two of them stay for the iteration's own values (a cascade's input and a
 * stage's output).
 *
 * @module compile/fp-registers
 */

export const FP_REGISTERS = 15
export const FP_RESERVE = 2

/** Of the `optional` values a loop could hold beside `carried` others live through it, the ones it
 *  holds: all where they fit, else the most used (`uses(v)`, first seen first among equals), as
 *  many as leave the reserve free. */
export function fitting(optional, carried, uses) {
  if (carried + optional.length <= FP_REGISTERS) return new Set(optional)
  const room = Math.max(0, FP_REGISTERS - FP_RESERVE - carried)
  return new Set(optional.map((v, i) => [v, uses(v), i]).sort((a, b) => b[1] - a[1] || a[2] - b[2]).slice(0, room).map(([v]) => v))
}

/**
 * How many memory locations a loop both loads and stores it keeps in locals
 * (optimize/keep-locations.js): every one where, with the values the loop
 * carries in locals already, it has at most CARRIED_ALL; else as many of the
 * first the body reaches as bring those to CARRIED_FIRST. Each is a value the loop
 * carries, on a chain every iteration waits on. Measured on one kernel family,
 * a cascade of second-order sections, four locations a section
 * (bench/_loops/promote.mjs, ns a sample, the state in arrays against in
 * locals): four sections (16) gain on a Xeon 8573C (5.98 / 4.37), an EPYC 7763
 * (7.6 / 6.08) and an Apple M4 Max (6.0 / 3.74); at eight sections on the EPYC
 * all 32 lose (18.0 against 22.83), the first 8, 12 and 16 run 17.4, 17.2 and
 * 19.0. Kept by the pass, the first twelve of a cascade written out section by
 * section ran 1.08 times main's time on that EPYC at six and at eight sections,
 * and 0.94 where the sections stand in a loop; the first eight ran 0.91 to 0.92
 * of main's on an EPYC 9V45 and 1.02 on a Xeon 6975P-C written out, 0.88 and
 * 0.97 in the loop (the 7763 was not drawn for eight). So eight: the fewer
 * kept, the less a file of fifteen registers is asked. The same counts bind
 * integer locations: a ring's write index among 4 and among 16 in an
 * Int32Array ran 0.87 and 0.74 of main's time on the 7763.
 */
export const CARRIED_ALL = 16
export const CARRIED_FIRST = 8
