// A table emptied ahead of each use: a loop that stores one constant over the whole of it, 0 or -1 (the mark of
// an empty slot), alone, with the table read through right after, and with the table probed at places that each
// hang on the last one read (a hash table's lookups: what is timed is where the fill left the table's lines).
// The length is told at run time. 64 bytes to 256 KB; 65,536 elements a call, whatever the table's length.
const SIZES = [16, 64, 256, 1024, 4096, 16384, 65536]
const emptied = (n, v) => `const n = t${n}.length; let acc = 0
  for (let r = 0; r < ${65536 / n}; r++) { for (let i = 0; i < n; i++) t${n}[i] = ${v}; acc += t${n}[r % n]; t${n}[(r * 5) % n] = r }
  return acc`
const read = (n, v) => `const n = t${n}.length; let acc = 0
  for (let r = 0; r < ${65536 / n}; r++) { for (let i = 0; i < n; i++) t${n}[i] = ${v}; t${n}[(r * 5) % n] = r; let s = 0; for (let i = 0; i < n; i++) s = (s + t${n}[i]) | 0; acc += s }
  return acc`
const probed = (n, v) => `const n = t${n}.length, m = n - 1; let h = 1
  for (let r = 0; r < ${65536 / n}; r++) { for (let i = 0; i < n; i++) t${n}[i] = ${v}; for (let i = 0; i < n; i += 4) h = (Math.imul(h + i + t${n}[h & m], 0x9e3779b1) >>> 7) & m }
  return h`
const name = (n) => n < 256 ? `${n * 4} bytes` : `${n / 256} KB`
export default {
  n: 65536, reps: 60,
  pre: `${SIZES.map(k => `let t${k} = new Int32Array(1)`).join('\n')}
export let init = () => {
  let none = 0
  for (let i = 0; i < 8; i++) if (Math.sin(i) > 2) none++
  ${SIZES.map(k => `t${k} = new Int32Array(${k} + none)`).join('; ')}
}`,
  kernels: Object.fromEntries([-1, 0].flatMap(v => [['emptied', emptied], ['then read', read], ['then probed', probed]]
    .flatMap(([what, body]) => SIZES.map(k => [`${name(k)} of ${v}, ${what}`, body(k, v)])))),
}
