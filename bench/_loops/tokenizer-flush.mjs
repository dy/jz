// A tokenizer's scan (tokenizer's shape), reading the string as tokenizer-width.mjs does: the spellings differ only
// in how a number token ends. At every character that is not a digit, a number in progress is hashed and cleared: as
// written, a branch on `inNum` (jz's form, as in tokenizer: an `if` executed at 33.8K characters a run there, taken
// at about 2.6K); beside it, the hash computed whatever `inNum` says and chosen by it (`select`, no branch: the
// form of the C rival's build, whose hash chain then runs through the select at every such character). Neither
// counts the number token (the count's `+= inNum` would make the counter's range unknown and add a check to every
// round; the WAT of both is otherwise the same). If the branch-free spelling is faster on x64 by more than 5%, the
// flush's branch is a cause of tokenizer's gap; if it is slower, the C rival pays for its select and the cause is
// elsewhere.
const scan = (flush) => `const s = src
let h = -2128831035, num = 0, inNum = 0, inId = 0, tokens = 0
for (let i = 0; i < N; i++) {
  const c = s.charCodeAt(i)
  if (c >= 48 && c <= 57) { num = (num * 10 + (c - 48)) | 0; inNum = 1 }
  else {
    ${flush}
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
let src = ''
export let init = () => { src = ''; for (let i = 0; i < 512; i++) src = src + LINE }`,
  kernels: {
    'if (inNum) { h = mix; num = 0; … }': scan('if (inNum) { h = Math.imul(h ^ num, 16777619); num = 0; inNum = 0 }'),
    'h = inNum ? mix : h; num = 0; …': scan('h = inNum ? Math.imul(h ^ num, 16777619) : h; num = 0; inNum = 0'),
  },
}
