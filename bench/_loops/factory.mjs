// Functions made inside a function, as a factory, a library's wrapper and a bundler's make them: a voice over a
// table with its phase and its steps, a biquad with its delays, a mixer of words over one heap (the shape a C
// library has once translated to JavaScript). Each in a wrapper called where it stands, in a factory called once by
// its name, in one called twice, and with its names at the module's level by hand. What the functions of one frame
// share is read through a record and called through a table where the frame may be made again, and is the module's
// own where it is made once. 4,096 samples a call.
const N = 4096
const VOICE = `const table = new Float32Array(1024), step = freq * 1024 / 48000
  let phase = 0
  for (let i = 0; i < 1024; i++) table[i] = Math.sin(i * 6.283185307179586 / 1024)
  function at(p) { const i = p | 0, f = p - i; return table[i & 1023] + f * (table[(i + 1) & 1023] - table[i & 1023]) }
  function tick() { phase += step; if (phase >= 1024) phase -= 1024; return at(phase) }`
const BIQUAD = `let z1 = 0, z2 = 0
  const tick = (x) => { const y = b0 * x + z1; z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y; return y }`
const WORDS = `const words = new Int32Array(1024)
  let carry = 0
  function rotl(x, r) { return x << r | x >>> 32 - r }
  function round(p, x) { const a = words[p], b = a + x | 0; carry = b >>> 0 < a >>> 0 ? 1 : 0; words[p] = rotl(b, 7) ^ words[p + 1 & 1023]; return words[p] }
  function mix(n, seed) { let h = seed; for (let i = 0; i < n; i++) h = rotl(h, 5) + round(i & 1023, h) + carry | 0; return h }`
const fill = (f) => `for (let i = 0; i < N; i++) out[i] = ${f}; return out[N - 1]`
export default {
  n: N, reps: 500,
  pre: `const N = ${N}
const inp = new Float32Array(N), out = new Float32Array(N)
export let init = () => { let s = 7; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; inp[i] = ((s >>> 8) & 1023) / 512 - 1 } }
const voiceHere = (function (freq) { ${VOICE}
  return { tick, reset() { phase = 0 } } })(440)
function makeVoice(freq) { ${VOICE}
  return { tick, reset() { phase = 0 } } }
const voiceOnce = makeVoice(330)
function voiceOf(freq) { ${VOICE}
  return { tick, reset() { phase = 0 } } }
const voiceA = voiceOf(220), voiceB = voiceOf(221)
const makeFilter = (b0, b1, b2, a1, a2) => { ${BIQUAD}
  return tick }
const filterOnce = makeFilter(0.2, 0.4, 0.2, -0.3, 0.1)
const filterOf = (b0, b1, b2, a1, a2) => { ${BIQUAD}
  return tick }
const filterA = filterOf(0.2, 0.4, 0.2, -0.3, 0.1), filterB = filterOf(0.3, 0.1, 0.3, 0.2, -0.1)
const wordsHere = (() => { ${WORDS}
  return { mix } })()
function wordsOf() { ${WORDS}
  return { mix } }
const wordsA = wordsOf(), wordsB = wordsOf()
${VOICE.replace('freq', '440').replaceAll('table', 'table0').replaceAll('phase', 'phase0').replaceAll('step', 'step0').replaceAll('at(', 'at0(').replaceAll('tick', 'voice0')}
${WORDS.replaceAll('words', 'words0').replaceAll('carry', 'carry0').replaceAll('rotl', 'rotl0').replaceAll('round', 'round0').replaceAll('mix', 'mix0')}`,
  kernels: {
    'a voice, its wrapper called where it stands': fill('voiceHere.tick()'),
    'a voice of a factory called once': fill('voiceOnce.tick()'),
    'two voices of one factory': fill('voiceA.tick() + voiceB.tick()'),
    'a voice at the module\'s level': fill('voice0()'),
    'a biquad of a factory called once': fill('filterOnce(inp[i])'),
    'two biquads of one factory': fill('filterB(filterA(inp[i]))'),
    'words over a heap, in a wrapper': 'return wordsHere.mix(N, 7)',
    'words over a heap, two of one factory': 'return wordsA.mix(N, 7) ^ wordsB.mix(N, 9)',
    'words over a heap, at the module\'s level': 'return mix0(N, 7)',
  },
}
