// A bit reader over a Uint8Array (bench/decode-alac's `read`): n bits at a bit cursor, three bytes read at
// `cursor >> 3`, the cursor advanced by n. The cursor held as the source holds it (a record's field, a Number),
// in a local Number, in a local kept an int32; and the three reads under the reads' own tests against one test of
// the last index written by hand. 4,096 fields a call over 12 KB, widths 1 to 16 bits.
const field = (cursor, advance) => `let v = (d[o] << 16 | d[o + 1] << 8 | d[o + 2]) << (${cursor} & 7) & 16777215; ${advance}; s = (s + (v >>> 24 - n)) | 0`
const guarded = (cursor, advance) => `let v = 0
      if (o >= 0 && o + 2 < len) v = (d[o] << 16 | d[o + 1] << 8 | d[o + 2]) << (${cursor} & 7) & 16777215
      else v = ((o < len ? d[o] : 0) << 16 | (o + 1 < len ? d[o + 1] : 0) << 8 | (o + 2 < len ? d[o + 2] : 0)) << (${cursor} & 7) & 16777215
      ${advance}; s = (s + (v >>> 24 - n)) | 0`
export default {
  n: 4096, reps: 3000,
  pre: `const N = 4096
const data = new Uint8Array(12288), widths = new Int32Array(N)
const bb = { data, pos: 0, realLen: 12288 }
const read = (bb, n) => { let p = bb.pos, o = p >> 3, d = bb.data
  let v = (d[o] << 16 | d[o + 1] << 8 | d[o + 2]) << (p & 7) & 16777215
  bb.pos = p + n
  return v >>> 24 - n }
export let init = () => {
  let s = 12345
  for (let i = 0; i < 12288; i++) { s = (s * 1103515245 + 12345) | 0; data[i] = (s >>> 16) & 255 }
  for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; widths[i] = 1 + ((s >>> 16) & 15) }
}`,
  kernels: {
    'the cursor a record\'s field, read by a helper': `bb.pos = 0; let s = 0; for (let i = 0; i < N; i++) s = (s + read(bb, widths[i])) | 0; return s`,
    'the cursor a record\'s field, read in the loop': `bb.pos = 0; let s = 0; const d = bb.data
    for (let i = 0; i < N; i++) { const n = widths[i], p = bb.pos, o = p >> 3; ${field('p', 'bb.pos = p + n')} }
    return s`,
    'the cursor a local Number': `let s = 0, p = 0; const d = data
    for (let i = 0; i < N; i++) { const n = widths[i], o = p >> 3; ${field('p', 'p = p + n')} }
    return s`,
    'the cursor a local kept an int32': `let s = 0, p = 0; const d = data
    for (let i = 0; i < N; i++) { const n = widths[i], o = p >> 3; ${field('p', 'p = (p + n) | 0')} }
    return s`,
    'a local int32, the three bytes under one test': `let s = 0, p = 0; const d = data, len = d.length
    for (let i = 0; i < N; i++) { const n = widths[i], o = p >> 3; ${guarded('p', 'p = (p + n) | 0')} }
    return s`,
    'a record\'s field, the three bytes under one test': `bb.pos = 0; let s = 0; const d = bb.data, len = d.length
    for (let i = 0; i < N; i++) { const n = widths[i], p = bb.pos, o = p >> 3; ${guarded('p', 'bb.pos = p + n')} }
    return s`,
  },
}
