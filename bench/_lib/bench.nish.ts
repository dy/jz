// Shared timing, checksum and output for the nish ports: the nish sibling of
// bench.h, bench.goose, bench.zig, bench.mbt and bench.tov. A port imports what
// it uses (`import { mix, ... } from "../_lib/bench.nish"`) and prints the one
// `median_us=… checksum=… samples=… stages=… runs=…` line bench.mjs parses.
//
// Unsigned arithmetic always wraps in nish, so the FNV step is the plain u32
// multiply of benchlib.js's Math.imul.

import { monotonicNanos } from "nish:process"

/** Milliseconds on the monotonic clock: performance.now() of the JS cases. */
export const nowMs = (): f64 => toF64(monotonicNanos()) / 1000000.0

export const mix = (h: u32, x: u32): u32 => (h ^ x) * 0x01000193

/** FNV-style hash over every 128th element (benchlib.js checksumU32). */
export const checksumU32 = (xs: u32[]): u32 => {
  let h: u32 = 2166136261
  for (let i = 0; i < xs.length; i += 128) {
    h = mix(h, xs[i])
  }
  return h
}

/** The same over an Int32Array's elements, their bits read as u32. */
export const checksumI32 = (xs: i32[]): u32 => {
  let h: u32 = 2166136261
  for (let i = 0; i < xs.length; i += 128) {
    h = mix(h, toU32(xs[i]))
  }
  return h
}

/** FNV-style hash over every byte (benchlib.js checksumU8). */
export const checksumU8 = (xs: u8[]): u32 => {
  let h: u32 = 2166136261
  for (let i = 0; i < xs.length; i++) {
    h = mix(h, toU32(xs[i]))
  }
  return h
}

/** Every 256th 32-bit word of the f64 buffer's bytes, little-endian (benchlib.js
 *  checksumF64 hashes a Uint32Array view of the same memory): the stride is even,
 *  so each word is the low half of every 128th value. */
export const checksumF64 = (xs: f64[]): u32 => {
  let h: u32 = 2166136261
  for (let i = 0; i < xs.length; i += 128) {
    h = mix(h, toU32(f64ToBits(xs[i]) & 0xffffffff))
  }
  return h
}

/** Every value at single precision, its 32 bits hashed (benchlib.js
 *  checksumF64Near): engines a few ulp apart agree, a wrong result does not. */
export const checksumF64Near = (xs: f64[]): u32 => {
  let h: u32 = 2166136261
  for (let i = 0; i < xs.length; i++) {
    h = mix(h, toU32(f32ToBits(toF32(xs[i]))))
  }
  return h
}

/** The same at 16 significant bits (benchlib.js checksumF64Near16). */
export const checksumF64Near16 = (xs: f64[]): u32 => {
  let h: u32 = 2166136261
  for (let i = 0; i < xs.length; i++) {
    h = mix(h, toU32(f32ToBits(toF32(xs[i]))) >>> 8)
  }
  return h
}

/** Middle sample in microseconds, truncated (benchlib.js medianUs). */
export const medianUs = (samples: f64[]): i32 => {
  for (let i = 1; i < samples.length; i++) {
    const v = samples[i]
    let j = i - 1
    while (j >= 0 && samples[j] > v) {
      samples[j + 1] = samples[j]
      j--
    }
    samples[j + 1] = v
  }
  const mid = (samples.length - 1) >> 1
  return toI32(samples[mid] * 1000.0)
}

export const printResult = (median: i32, checksum: u32, samples: i64, stages: i32, runs: i32): void => {
  console.log(`median_us=${median} checksum=${checksum} samples=${samples} stages=${stages} runs=${runs}`)
}
