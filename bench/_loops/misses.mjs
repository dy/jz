// A sum of typed-array reads at a byte index: bench/decode-dsd's first stage, where a byte indexes each of a
// closure's list of Float32Array tables, two reads a round. Tables all of one count hold every byte (the
// summary's elemShapes, type/loop-versioning.js heldElemLen): the reads test nothing. Tables of two counts keep
// each read's test; a read past an array's end is undefined, NaN in the sum, and the sum's canonicalization
// past its loop makes every NaN the one NaN, so no read converts its own miss (optimize/nan-canon.js). Spelt as
// decode-dsd spells it, the bytes read first, the round tests the ring's length before anything else: the cursor
// and the length read once ahead of the loop (optimize/still-loads.js). 4,096 rounds a call over twelve tables.
export default {
  n: 4096 * 12, reps: 300,
  pre: `const N = 4096
const make = (C, len) => {
  const tables = Array.from({ length: C }, () => new Float32Array(len)), buf = new Uint8Array(N)
  let pos = 0
  return {
    fill() { let s = 12345; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; buf[i] = (s >>> 16) & 255 }
      for (let t = 0; t < C; t++) for (let j = 0; j < len; j++) tables[t][j] = (t * 256 + j) / 1024 - 1.5 },
    push() { let s = 0
      for (let i = 0; i < C; i++) s += tables[i][buf[pos - i & 4095]] + tables[i][buf[pos + i & 4095]]
      pos = pos + 1 & 4095; return s } } }
const one = (C) => {
  const tables = Array.from({ length: C }, () => new Float32Array(256)), buf = new Uint8Array(N)
  let pos = 0
  return {
    fill() { let s = 12345; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; buf[i] = (s >>> 16) & 255 }
      for (let t = 0; t < C; t++) for (let j = 0; j < 256; j++) tables[t][j] = (t * 256 + j) / 1024 - 1.5 },
    push() { let s = 0
      for (let i = 0; i < C; i++) s += tables[i][buf[pos - i & 4095]] + tables[i][buf[pos + i & 4095]]
      pos = pos + 1 & 4095; return s },
    first() { let s = 0
      for (let i = 0; i < C; i++) { const a = buf[pos - i & 4095], b = buf[pos + i & 4095]; s += tables[i][a] + tables[i][b] }
      pos = pos + 1 & 4095; return s } } }
const ch = one(12), wide = make(12, 256), narrow = make(12, 200)
const tables = Array.from({ length: 12 }, () => new Float32Array(256)), buf = new Uint8Array(N)
export let init = () => { ch.fill(); wide.fill(); narrow.fill(); let s = 12345
  for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; buf[i] = (s >>> 16) & 255 }
  for (let t = 0; t < 12; t++) for (let j = 0; j < 256; j++) tables[t][j] = (t * 256 + j) / 1024 - 1.5 }`,
  kernels: {
    'a closure\'s tables of one count, decode-dsd\'s push': 'let s = 0; for (let k = 0; k < N; k++) s += ch.push(); return s',
    'the same, the bytes read first, as decode-dsd spells it': 'let s = 0; for (let k = 0; k < N; k++) s += ch.first(); return s',
    'a closure\'s tables of two counts, each read tested': 'let s = 0; for (let k = 0; k < N; k++) s += wide.push(); return s',
    'the tables at module scope': `let s = 0
    for (let k = 0; k < N; k++) for (let i = 0; i < 12; i++) s += tables[i][buf[k - i & 4095]] + tables[i][buf[k + i & 4095]]
    return s`,
  },
}
