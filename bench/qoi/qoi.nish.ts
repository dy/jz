// qoi.nish.ts: nish port of qoi.js (same image, passes and checksum): QOI
// lossless encode + decode round-trip of an RGBA image, the round-trip match
// folded into the checksum.

import { medianUs, mix, nowMs, printResult } from "../_lib/bench.nish"

const NPIX: i32 = 256 * 256 // RGBA pixels
const IMG_LEN: i32 = NPIX * 4
const CAP: i32 = NPIX * 5 + 64 // worst-case QOI output (all RGBA literals) + headroom
const N_ITERS: i32 = 10 // encode+decode passes per kernel run
const N_RUNS: i32 = 21
const N_WARMUP: i32 = 5

// Deterministic image with structure so all six QOI ops fire: flat runs, small
// deltas (diff/luma), fresh colours (rgb/index), and alpha changes (rgba).
const mkImage = (img: u8[]): void => {
  let x: u32 = 0x12345678
  let r = 128
  let g = 128
  let b = 128
  let a = 255
  for (let p = 0; p < NPIX; p++) {
    x = x * 1103515245 + 12345
    const roll = toI32((x >>> 28) & 7)
    if (roll < 3) {
      // keep previous pixel: run-length
    } else if (roll < 6) {
      r = (r + (toI32((x >>> 4) & 3) - 1)) & 255 // small delta: diff / luma
      g = (g + (toI32((x >>> 6) & 3) - 1)) & 255
      b = (b + (toI32((x >>> 8) & 3) - 1)) & 255
    } else if (roll === 6) {
      r = toI32((x >>> 10) & 255) // fresh colour
      g = toI32((x >>> 16) & 255)
      b = toI32((x >>> 20) & 255)
    } else {
      a = toI32((x >>> 12) & 255) // alpha change: rgba
    }
    const o = p << 2
    img[o] = toU8(r)
    img[o + 1] = toU8(g)
    img[o + 2] = toU8(b)
    img[o + 3] = toU8(a)
  }
}

const encode = (img: u8[], npix: i32, ir: u8[], ig: u8[], ib: u8[], ia: u8[], out: u8[]): i32 => {
  for (let i = 0; i < 64; i++) {
    ir[i] = 0
    ig[i] = 0
    ib[i] = 0
    ia[i] = 0
  }
  let pr = 0
  let pg = 0
  let pb = 0
  let pa = 255
  let run = 0
  let op = 0
  for (let p = 0; p < npix; p++) {
    const o = p << 2
    const r = toI32(img[o])
    const g = toI32(img[o + 1])
    const b = toI32(img[o + 2])
    const a = toI32(img[o + 3])
    if (r === pr && g === pg && b === pb && a === pa) {
      run++
      if (run === 62 || p === npix - 1) {
        out[op] = toU8(0xc0 | (run - 1))
        op++
        run = 0
      }
    } else {
      if (run > 0) {
        out[op] = toU8(0xc0 | (run - 1))
        op++
        run = 0
      }
      const h = (r * 3 + g * 5 + b * 7 + a * 11) & 63
      if (toI32(ir[h]) === r && toI32(ig[h]) === g && toI32(ib[h]) === b && toI32(ia[h]) === a) {
        out[op] = toU8(h) // QOI_OP_INDEX (0x00 | h)
        op++
      } else {
        ir[h] = toU8(r)
        ig[h] = toU8(g)
        ib[h] = toU8(b)
        ia[h] = toU8(a)
        if (a === pa) {
          const vr = ((r - pr) << 24) >> 24 // signed-8-bit wraparound
          const vg = ((g - pg) << 24) >> 24
          const vb = ((b - pb) << 24) >> 24
          const vgr = vr - vg
          const vgb = vb - vg
          if (vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1) {
            out[op] = toU8(0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2))
            op++
          } else if (vgr >= -8 && vgr <= 7 && vg >= -32 && vg <= 31 && vgb >= -8 && vgb <= 7) {
            out[op] = toU8(0x80 | (vg + 32))
            out[op + 1] = toU8(((vgr + 8) << 4) | (vgb + 8))
            op += 2
          } else {
            out[op] = 0xfe
            out[op + 1] = toU8(r)
            out[op + 2] = toU8(g)
            out[op + 3] = toU8(b)
            op += 4
          }
        } else {
          out[op] = 0xff
          out[op + 1] = toU8(r)
          out[op + 2] = toU8(g)
          out[op + 3] = toU8(b)
          out[op + 4] = toU8(a)
          op += 5
        }
      }
    }
    pr = r
    pg = g
    pb = b
    pa = a
  }
  return op
}

const decode = (inp: u8[], clen: i32, npix: i32, ir: u8[], ig: u8[], ib: u8[], ia: u8[], out: u8[]): i32 => {
  for (let i = 0; i < 64; i++) {
    ir[i] = 0
    ig[i] = 0
    ib[i] = 0
    ia[i] = 0
  }
  let pr = 0
  let pg = 0
  let pb = 0
  let pa = 255
  let run = 0
  let ip = 0
  for (let p = 0; p < npix; p++) {
    if (run > 0) {
      run--
    } else if (ip < clen) {
      const b0 = toI32(inp[ip])
      ip++
      if (b0 === 0xfe) {
        pr = toI32(inp[ip])
        pg = toI32(inp[ip + 1])
        pb = toI32(inp[ip + 2])
        ip += 3
      } else if (b0 === 0xff) {
        pr = toI32(inp[ip])
        pg = toI32(inp[ip + 1])
        pb = toI32(inp[ip + 2])
        pa = toI32(inp[ip + 3])
        ip += 4
      } else if ((b0 & 0xc0) === 0x00) {
        pr = toI32(ir[b0])
        pg = toI32(ig[b0])
        pb = toI32(ib[b0])
        pa = toI32(ia[b0])
      } else if ((b0 & 0xc0) === 0x40) {
        pr = (pr + ((b0 >> 4) & 3) - 2) & 255
        pg = (pg + ((b0 >> 2) & 3) - 2) & 255
        pb = (pb + (b0 & 3) - 2) & 255
      } else if ((b0 & 0xc0) === 0x80) {
        const b1 = toI32(inp[ip])
        ip++
        const vg = (b0 & 63) - 32
        pr = (pr + vg + ((b1 >> 4) & 15) - 8) & 255
        pg = (pg + vg) & 255
        pb = (pb + vg + (b1 & 15) - 8) & 255
      } else {
        run = b0 & 63
      }
      const h = (pr * 3 + pg * 5 + pb * 7 + pa * 11) & 63
      ir[h] = toU8(pr)
      ig[h] = toU8(pg)
      ib[h] = toU8(pb)
      ia[h] = toU8(pa)
    }
    const o = p << 2
    out[o] = toU8(pr)
    out[o + 1] = toU8(pg)
    out[o + 2] = toU8(pb)
    out[o + 3] = toU8(pa)
  }
  return ip
}

const runKernel = (img: u8[], ir: u8[], ig: u8[], ib: u8[], ia: u8[], comp: u8[], dec: u8[]): u32 => {
  let h: u32 = 0
  for (let it = 0; it < N_ITERS; it++) {
    const clen = encode(img, NPIX, ir, ig, ib, ia, comp)
    decode(comp, clen, NPIX, ir, ig, ib, ia, dec)
    let ok: u32 = 1
    for (let i = 0; i < IMG_LEN; i++) {
      if (dec[i] !== img[i]) {
        ok = 0
      }
    }
    h = mix(h, toU32(clen))
    for (let i = 0; i < clen; i++) {
      h = mix(h, toU32(comp[i]))
    }
    h = mix(h, ok)
    const j = (it % NPIX) << 2
    img[j] = img[j] + 1 // perturb so the codec can't be hoisted out of the loop
  }
  return h
}

export const main = (): i32 => {
  const img = new Array<u8>(IMG_LEN)
  const ir = new Array<u8>(64)
  const ig = new Array<u8>(64)
  const ib = new Array<u8>(64)
  const ia = new Array<u8>(64)
  const comp = new Array<u8>(CAP)
  const dec = new Array<u8>(IMG_LEN)
  mkImage(img)
  let cs: u32 = 0
  for (let i = 0; i < N_WARMUP; i++) {
    cs = runKernel(img, ir, ig, ib, ia, comp, dec)
  }

  const samples = new Array<f64>(N_RUNS)
  for (let i = 0; i < samples.length; i++) {
    const t0 = nowMs()
    cs = runKernel(img, ir, ig, ib, ia, comp, dec)
    samples[i] = nowMs() - t0
  }
  printResult(medianUs(samples), cs, toI64(NPIX) * toI64(N_ITERS), 1, N_RUNS)
  return 0
}
