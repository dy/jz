// A tokenizer's scan (tokenizer's shape): a source of 512 lines of code read a character at a time, digits gathered
// into a number, identifier and punctuation boundaries hashed into an FNV word. The spellings differ in where the
// characters come from: the string itself (`charCodeAt`: `i32.shl; i32.add; i32.load16_u` over 77 KB, the bench's
// own read), the same characters in a Uint16Array (the same three operators), and in a Uint8Array (`i32.add;
// i32.load8_u` over 39 KB: the C rival reads bytes). By the WAT the loops are otherwise the same but for one thing:
// the string's token count is an i64 (`i64.add`), the typed arrays' an i32. x64's L1 holds 32 KB (Zen 3, Zen 4) or
// 48 KB (Zen 5). If the Uint8Array is faster on x64 than the Uint16Array by more than 5%, the width of a character
// is a cause of tokenizer's gap; if the Uint16Array is faster than the string by as much, the string's read (or the
// i64 count) is, not the width.
const scan = (read) => `let h = -2128831035, num = 0, inNum = 0, inId = 0, tokens = 0
for (let i = 0; i < N; i++) {
  const c = ${read}
  if (c >= 48 && c <= 57) { num = (num * 10 + (c - 48)) | 0; inNum = 1 }
  else {
    if (inNum) { h = Math.imul(h ^ num, 16777619); tokens++; num = 0; inNum = 0 }
    if (isAlpha(c)) { if (!inId) { h = Math.imul(h ^ c, 16777619); tokens++ } inId = 1 }
    else { if (c > 32) { h = Math.imul(h ^ c, 16777619); tokens++ } inId = 0 }
  }
}
return Math.imul(h ^ tokens, 16777619) >>> 0`
export default {
  n: 39424, reps: 60,
  pre: `const LINE = 'let beta_77 = gamma + 40960; if (beta_77 <= 31) { score = score - beta_77; }\\n'
const N = LINE.length * 512
const isAlpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95
let src = '', u8 = new Uint8Array(N), u16 = new Uint16Array(N)
export let init = () => { src = ''; for (let i = 0; i < 512; i++) src = src + LINE; for (let i = 0; i < N; i++) { u8[i] = src.charCodeAt(i); u16[i] = src.charCodeAt(i) } }`,
  kernels: {
    'string: s.charCodeAt(i)': `const s = src; ${scan('s.charCodeAt(i)')}`,
    'Uint8Array: b[i]': `const b = u8; ${scan('b[i]')}`,
    'Uint16Array: w[i]': `const w = u16; ${scan('w[i]')}`,
  },
}
