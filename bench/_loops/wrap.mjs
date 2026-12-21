// An index that wraps once in a loop over its ring: a rotation (`y[i] = x[(i + k) % n]`), a
// polygon's next vertex (`(i + 1) % n`, the shoelace sum of its area), a correlation around a
// ring (`x[i] * x[(i + lag) % n]`) and a rotation in place by stores (`y[(i + k) % n] = x[i]`).
// The loop is as long as the ring (16 to 4,096 elements), so the remainder is the index itself
// up to the wrap and the index less the length after it. Where the wrap falls moves from round to
// round by a stride (5 or 7 elements: no run's length is the last one's), stays (the polygon's),
// or moves by one (`each lag in turn`, an autocorrelation's).
// 4,096 elements a call.
const rotate = (n) => `const n = x${n}.length; let acc = 0
  for (let r = 0; r < ${4096 / n}; r++) { const k = (r * 5 + 3) % n; for (let i = 0; i < n; i++) y${n}[i] = x${n}[(i + k) % n]; acc += y${n}[r % n] }
  return acc`
const stored = (n) => `const n = x${n}.length; let acc = 0
  for (let r = 0; r < ${4096 / n}; r++) { const k = (r * 5 + 3) % n; for (let i = 0; i < n; i++) y${n}[(i + k) % n] = x${n}[i]; acc += y${n}[r % n] }
  return acc`
const area = (n) => `const n = x${n}.length; let acc = 0
  for (let r = 0; r < ${4096 / n}; r++) { let s = 0; for (let i = 0; i < n; i++) s += x${n}[i] * y${n}[(i + 1) % n] - x${n}[(i + 1) % n] * y${n}[i]; acc += s }
  return acc`
const around = (n) => `const n = x${n}.length; let acc = 0
  for (let r = 0; r < ${4096 / n}; r++) { const lag = (r * 7 + 1) % n; let s = 0; for (let i = 0; i < n; i++) s += x${n}[i] * x${n}[(i + lag) % n]; acc += s }
  return acc`
const inTurn = (n) => `const n = x${n}.length; let acc = 0
  for (let r = 0; r < ${4096 / n}; r++) { const lag = r % n; let s = 0; for (let i = 0; i < n; i++) s += x${n}[i] * x${n}[(i + lag) % n]; acc += s }
  return acc`
const SIZES = [16, 32, 64, 256, 4096]
export default {
  n: 4096, reps: 400,
  pre: `${SIZES.map(k => `let x${k} = new Float64Array(1), y${k} = new Float64Array(1)`).join('\n')}
export let init = () => {
  let none = 0
  for (let i = 0; i < 8; i++) if (Math.sin(i) > 2) none++
  ${SIZES.map(k => `x${k} = new Float64Array(${k} + none); y${k} = new Float64Array(${k} + none); for (let j = 0; j < ${k}; j++) { x${k}[j] = (j * 7 % 13) - 6; y${k}[j] = (j * 5 % 11) - 5 }`).join('\n  ')}
}`,
  kernels: {
    ...Object.fromEntries(SIZES.map(k => [`a ring of ${k} rotated into another`, rotate(k)])),
    ...Object.fromEntries(SIZES.map(k => [`a ring of ${k} rotated by its stores`, stored(k)])),
    ...Object.fromEntries(SIZES.map(k => [`a polygon of ${k}, its area by the next vertex`, area(k)])),
    ...Object.fromEntries(SIZES.map(k => [`a ring of ${k} correlated around a lag`, around(k)])),
    ...Object.fromEntries(SIZES.map(k => [`a ring of ${k} correlated at each lag in turn`, inTurn(k)])),
  },
}
