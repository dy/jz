// Runs of elements moved, or set to nothing, by length (4 to 256, the run's own): a table copied to another, the
// table stepped an element a round just before (its bytes still on their way to the cache in the element's own
// width) or never written; a row shifted down by one with its first element put last, and a row shifted up with its
// last put first, round after round, so each round reads what the one before stored; a row cleared and stepped.
// Doubles, words of four bytes, bytes, and an Array of whole numbers.
const copy = (r, stepped) => `let p = 0
  for (let k = 0; k < N; k += m) { ${stepped ? `a${r}[p] = k; a${r}[(p + 1) % m] = k + 1; p = (p + 3) % m; ` : ''}for (let i = 0; i < m; i++) b${r}[i] = a${r}[i] }
  return b${r}[1]`
const down = (r) => `const e = m - 1
  for (let k = 0; k < N; k += m) { const t = a${r}[0]; for (let i = 0; i < e; i++) a${r}[i] = a${r}[i + 1]; a${r}[e] = t }
  return a${r}[1]`
const up = (r) => `const e = m - 1
  for (let k = 0; k < N; k += m) { const t = a${r}[e]; for (let i = e; i > 0; i--) a${r}[i] = a${r}[i - 1]; a${r}[0] = t }
  return a${r}[1]`
const clear = (r) => `let p = 0, s = 0
  for (let k = 0; k < N; k += m) { for (let i = 0; i < m; i++) b${r}[i] = 0; b${r}[p] = k; p = (p + 1) % m; s += b${r}[p] }
  return s`
const SIZES = [4, 8, 12, 16, 32, 64, 128, 256]
const KINDS = [['d', 'doubles', 'new Float64Array(256)'], ['w', 'words', 'new Int32Array(256)'], ['b', 'bytes', 'new Uint8Array(256)'], ['g', 'an Array', 'new Array(256).fill(0)']]
export default {
  n: 4096, reps: 400,
  pre: `const N = 4096
const cfg = new Float64Array(1)
${KINDS.map(([c, , make]) => `const a${c} = ${make}, b${c} = ${make}`).join('\n')}
export let init = () => { for (let i = 0; i < 256; i++) { ${KINDS.map(([c]) => `a${c}[i] = i * 7 % 13`).join('; ')} } }`,
  kernels: Object.fromEntries([['copied', (r) => copy(r, false)], ['stepped, copied', (r) => copy(r, true)], ['shifted down', down], ['shifted up', up], ['cleared', clear]]
    .flatMap(([what, body]) => KINDS.flatMap(([c, kind]) => SIZES.map(k => [`${kind}, ${k}: ${what}`, `const m = ${k} + (cfg[0] | 0); ${body(c)}`])))),
}
