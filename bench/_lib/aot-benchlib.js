// The functions of benchlib.js that BloodJS's `--aot` has no form for, in its subset
// (bloodjs.js): no view of an array's bytes, so a float's bits are read off by exact
// arithmetic; no string, so the result is kept as numbers. Every checksum is benchlib's
// (test/bench-competitors.js holds the two to each other), all outside the timed region.
let __jzResult0 = 0, __jzResult1 = 0, __jzResult2 = 0, __jzResult3 = 0, __jzResult4 = 0

// The low 32 bits of a double: its magnitude scaled by powers of two, which round
// nothing, to the 53-bit integer its significand is.
const __jzLowWord = (x) => {
  let m = Math.abs(x)
  if (!(m > 0 && m < Infinity)) return 0
  if (m < 2.2250738585072014e-308) return (m * 2 ** 537 * 2 ** 537) % 4294967296
  while (m < 4503599627370496) m *= 2
  while (m >= 9007199254740992) m /= 2
  return m % 4294967296
}

// The bits of a double rounded to single precision.
const __jzSingle = (x) => {
  const f = Math.fround(x)
  if (f !== f) return 2143289344
  const sign = f < 0 || 1 / f < 0 ? 2147483648 : 0
  let m = Math.abs(f), e = 127
  if (m === Infinity) return sign + 2139095040
  if (m < 1.1754943508222875e-38) return sign + m * 2 ** 149
  while (m >= 2) { m /= 2; e++ }
  while (m < 1) { m *= 2; e-- }
  return sign + (e + m - 1) * 8388608
}

export let checksumF64 = (out) => {
  let h = 0x811c9dc5 | 0
  for (let i = 0; i < out.length; i += 128) h = Math.imul(h ^ (__jzLowWord(out[i]) | 0), 0x01000193) | 0
  return h >>> 0
}

export let checksumF64Near = (out) => {
  let h = 0x811c9dc5 | 0
  for (let i = 0; i < out.length; i++) h = Math.imul(h ^ (__jzSingle(out[i]) | 0), 0x01000193) | 0
  return h >>> 0
}

export let checksumF64Near16 = (out) => {
  let h = 0x811c9dc5 | 0
  for (let i = 0; i < out.length; i++) h = Math.imul(h ^ ((__jzSingle(out[i]) >>> 8) | 0), 0x01000193) | 0
  return h >>> 0
}

export let printResult = (medianUs, checksum, samples, stages, runs) => {
  __jzResult0 = medianUs
  __jzResult1 = checksum
  __jzResult2 = samples
  __jzResult3 = stages
  __jzResult4 = runs
}
