// A call through a record's field that holds one of a few closures: a scheduler's task and its handler, a
// node and its visitor. Each list is of a class of its own with closures of its own, so the field of a list of k
// is known to hold those k closures and no other (one class for all the lists is one field, holding the closures
// of them all). An engine's own feedback takes a call of up to four targets apart and no more: the lists of five
// and up are where a module's own tests of the callee's index stand against the engine's general indirect call.
//   walked: a linked list in the order it was made, the same order every run (a predictor may learn it);
//   drawn:  an array's task picked by a generator whose state the module keeps, another order every run.
// The bodies are a line of arithmetic, or a short loop no inliner takes.
const LINE = (j) => `t.v + ${j * 2 + 1}`
const LOOP = (j) => `let x = t.v; for (let i = 0; i < 6; i++) x = (x * ${[31, 17, 13, 7, 29, 23, 19, 11][j]} + i) % ${1009 + j * 4}; return x`
const fns = (id, k, body) => Array.from({ length: k }, (_, j) => `  const ${id}_${j} = (t) => { st.calls++; ${body === LOOP ? LOOP(j) : 'return ' + LINE(j)} }`).join('\n')
// (the draw's high bits: the low ones of this generator repeat with a short period)
const draw = (k) => `s = (s * 1103515245 + 12345) >>> 0; const r = (s >>> 16) % ${k}`
const made = (id, k, ctor) => Array.from({ length: k }, (_, j) => `${j < k - 1 ? `r === ${j} ? ` : ''}${ctor(`${id}_${j}`)}`).join(' : ')
const walked = (id, k, body) => `${fns(id, k, body)}
  { let l = null, s = 12345
    for (let i = 0; i < N; i++) { ${draw(k)}; l = ${made(id, k, f => `new T${id}(l, ${f}, i & 255)`)} }
    ${id} = l }`
const drawn = (id, k) => `${fns(id, k, LINE)}
  { let s = 12345
    for (let i = 0; i < N; i++) { ${draw(k)}; ${id}.push(${made(id, k, f => `new T${id}(${f}, i & 255)`)}) } }`
const WALKED = [1, 2, 4, 5, 8, 16], LOOPED = [4, 8], DRAWN = [2, 5, 16]
const WALK = (id) => `let acc = 0; for (let t = ${id}; t !== null; t = t.link) acc += t.fn(t); return acc`
export default {
  n: 16384, reps: 400,
  pre: `const N = 16384
${[...WALKED.map(k => 'w' + k), ...LOOPED.map(k => 'g' + k)].map(id => `class T${id} { constructor(link, fn, v) { this.link = link; this.fn = fn; this.v = v } }`).join('\n')}
${DRAWN.map(k => `class Td${k} { constructor(fn, v) { this.fn = fn; this.v = v } }`).join('\n')}
let ${[...WALKED.map(k => `w${k} = null`), ...LOOPED.map(k => `g${k} = null`)].join(', ')}, seed = 1
const ${DRAWN.map(k => `d${k} = []`).join(', ')}
export let init = () => {
  const st = { calls: 0 }
${WALKED.map(k => walked('w' + k, k, LINE)).join('\n')}
${LOOPED.map(k => walked('g' + k, k, LOOP)).join('\n')}
${DRAWN.map(k => drawn('d' + k, k)).join('\n')}
}`,
  kernels: {
    ...Object.fromEntries(WALKED.map(k => [`walked, one of ${k}, a line each`, WALK('w' + k)])),
    ...Object.fromEntries(LOOPED.map(k => [`walked, one of ${k}, a loop each`, WALK('g' + k)])),
    ...Object.fromEntries(DRAWN.map(k => [`drawn, one of ${k}, a line each`,
      `let acc = 0, s = seed; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) >>> 0; const t = d${k}[(s >>> 16) & (N - 1)]; acc += t.fn(t) } seed = s; return acc`])),
  },
}
