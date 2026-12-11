// A cascade of second-order sections a sample (bench/biquad's loop), its coefficients and its state held in typed
// arrays and read and written every sample, against the same cascade with them held in locals around the loop over
// the samples (the coefficients alone, the state alone, both): what keeping a loop's fixed memory in locals is worth,
// at one, two, four and eight sections. 4,096 samples a call. And one integer location of the same kind, a ring's
// write index, in an element, in a field, against in a local: one ring and four, eight, sixteen.
const arrays = (ns, co, st) => `for (let i = 0; i < N; i++) { let v = x[i]
    for (let s = 0; s < ${ns}; s++) { const c = s * 5, sb = s * 4
      const b0 = ${co}[c], b1 = ${co}[c + 1], b2 = ${co}[c + 2], a1 = ${co}[c + 3], a2 = ${co}[c + 4]
      const x1 = ${st}[sb], x2 = ${st}[sb + 1], y1 = ${st}[sb + 2], y2 = ${st}[sb + 3]
      const y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
      ${st}[sb] = v; ${st}[sb + 1] = x1; ${st}[sb + 2] = y; ${st}[sb + 3] = y1
      v = y }
    out[i] = v }
  return out[N - 1]`
const stages = (ns) => [...Array(ns).keys()]
// the coefficients read once ahead of the loop, the state as `kept` says
const coeffsOf = (ns, co) => stages(ns).map(k => `const b0_${k} = ${co}[${k * 5}], b1_${k} = ${co}[${k * 5 + 1}], b2_${k} = ${co}[${k * 5 + 2}], a1_${k} = ${co}[${k * 5 + 3}], a2_${k} = ${co}[${k * 5 + 4}]`).join('\n  ')
const locals = (ns, co, st) => `${coeffsOf(ns, co)}
  ${stages(ns).map(k => `let x1_${k} = ${st}[${k * 4}], x2_${k} = ${st}[${k * 4 + 1}], y1_${k} = ${st}[${k * 4 + 2}], y2_${k} = ${st}[${k * 4 + 3}]`).join('\n  ')}
  for (let i = 0; i < N; i++) { let v = x[i]
    ${stages(ns).map(k => `{ const y = b0_${k} * v + b1_${k} * x1_${k} + b2_${k} * x2_${k} - a1_${k} * y1_${k} - a2_${k} * y2_${k}; x2_${k} = x1_${k}; x1_${k} = v; y2_${k} = y1_${k}; y1_${k} = y; v = y }`).join('\n    ')}
    out[i] = v }
  ${stages(ns).map(k => `${st}[${k * 4}] = x1_${k}; ${st}[${k * 4 + 1}] = x2_${k}; ${st}[${k * 4 + 2}] = y1_${k}; ${st}[${k * 4 + 3}] = y2_${k}`).join('\n  ')}
  return out[N - 1]`
const coeffsOnly = (ns, co, st) => `${coeffsOf(ns, co)}
  for (let i = 0; i < N; i++) { let v = x[i]
    ${stages(ns).map(k => `{ const x1 = ${st}[${k * 4}], x2 = ${st}[${k * 4 + 1}], y1 = ${st}[${k * 4 + 2}], y2 = ${st}[${k * 4 + 3}]
      const y = b0_${k} * v + b1_${k} * x1 + b2_${k} * x2 - a1_${k} * y1 - a2_${k} * y2
      ${st}[${k * 4}] = v; ${st}[${k * 4 + 1}] = x1; ${st}[${k * 4 + 2}] = y; ${st}[${k * 4 + 3}] = y1; v = y }`).join('\n    ')}
    out[i] = v }
  return out[N - 1]`
// the state in locals, the coefficients read off their array every sample
const stateOnly = (ns, co, st) => `${stages(ns).map(k => `let x1_${k} = ${st}[${k * 4}], x2_${k} = ${st}[${k * 4 + 1}], y1_${k} = ${st}[${k * 4 + 2}], y2_${k} = ${st}[${k * 4 + 3}]`).join('\n  ')}
  for (let i = 0; i < N; i++) { let v = x[i]
    ${stages(ns).map(k => `{ const y = ${co}[${k * 5}] * v + ${co}[${k * 5 + 1}] * x1_${k} + ${co}[${k * 5 + 2}] * x2_${k} - ${co}[${k * 5 + 3}] * y1_${k} - ${co}[${k * 5 + 4}] * y2_${k}; x2_${k} = x1_${k}; x1_${k} = v; y2_${k} = y1_${k}; y1_${k} = y; v = y }`).join('\n    ')}
    out[i] = v }
  ${stages(ns).map(k => `${st}[${k * 4}] = x1_${k}; ${st}[${k * 4 + 1}] = x2_${k}; ${st}[${k * 4 + 2}] = y1_${k}; ${st}[${k * 4 + 3}] = y2_${k}`).join('\n  ')}
  return out[N - 1]`
// the state of the first `kept` sections in locals, the rest and every coefficient in their arrays
const stateFirst = (ns, kept, co, st) => `${stages(kept).map(k => `let x1_${k} = ${st}[${k * 4}], x2_${k} = ${st}[${k * 4 + 1}], y1_${k} = ${st}[${k * 4 + 2}], y2_${k} = ${st}[${k * 4 + 3}]`).join('\n  ')}
  for (let i = 0; i < N; i++) { let v = x[i]
    ${stages(ns).map(k => k < kept
      ? `{ const y = ${co}[${k * 5}] * v + ${co}[${k * 5 + 1}] * x1_${k} + ${co}[${k * 5 + 2}] * x2_${k} - ${co}[${k * 5 + 3}] * y1_${k} - ${co}[${k * 5 + 4}] * y2_${k}; x2_${k} = x1_${k}; x1_${k} = v; y2_${k} = y1_${k}; y1_${k} = y; v = y }`
      : `{ const x1 = ${st}[${k * 4}], x2 = ${st}[${k * 4 + 1}], y1 = ${st}[${k * 4 + 2}], y2 = ${st}[${k * 4 + 3}]
      const y = ${co}[${k * 5}] * v + ${co}[${k * 5 + 1}] * x1 + ${co}[${k * 5 + 2}] * x2 - ${co}[${k * 5 + 3}] * y1 - ${co}[${k * 5 + 4}] * y2
      ${st}[${k * 4}] = v; ${st}[${k * 4 + 1}] = x1; ${st}[${k * 4 + 2}] = y; ${st}[${k * 4 + 3}] = y1; v = y }`).join('\n    ')}
    out[i] = v }
  ${stages(kept).map(k => `${st}[${k * 4}] = x1_${k}; ${st}[${k * 4 + 1}] = x2_${k}; ${st}[${k * 4 + 2}] = y1_${k}; ${st}[${k * 4 + 3}] = y2_${k}`).join('\n  ')}
  return out[N - 1]`
// A ring's write index, an integer location every sample reads and stores, `r` rings over a sample: in elements
// of an Int32Array, in an object's field, against held in locals around the loop.
const ringsIn = (r) => `for (let i = 0; i < N; i++) { let v = x[i]
    for (let k = 0; k < ${r}; k++) { const p = pos[k], o = k * 64
      buf[o + p] = v; v = v * 0.5 + buf[o + ((p - 17 - k) & 63)]; pos[k] = (p + 1) & 63 }
    out[i] = v }
  return out[N - 1]`
const ringField = `for (let i = 0; i < N; i++) { const p = ring.pos
    buf[p] = x[i]; out[i] = buf[(p - 17) & 63]; ring.pos = (p + 1) & 63 }
  return out[N - 1]`
const ringsLocal = (r) => `${stages(r).map(k => `let p${k} = pos[${k}]`).join('; ')}
  for (let i = 0; i < N; i++) { let v = x[i]
    ${stages(r).map(k => `buf[${k * 64} + p${k}] = v; v = v * 0.5 + buf[${k * 64} + ((p${k} - ${17 + k}) & 63)]; p${k} = (p${k} + 1) & 63`).join('\n    ')}
    out[i] = v }
  ${stages(r).map(k => `pos[${k}] = p${k}`).join('; ')}
  return out[N - 1]`
export default {
  n: 4096, reps: 600,
  pre: `const N = 4096
const x = new Float64Array(N), out = new Float64Array(N)
const c8 = new Float64Array(40), s8 = new Float64Array(32)
const buf = new Float64Array(64 * 16), pos = new Int32Array(16), ring = { pos: 0 }
export let init = () => {
  let s = 12345
  for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; x[i] = ((s >>> 8) & 65535) / 32768 - 1 }
  for (let k = 0; k < 8; k++) { c8[k * 5] = 0.2 + k * 0.01; c8[k * 5 + 1] = 0.4; c8[k * 5 + 2] = 0.2; c8[k * 5 + 3] = -0.3 + k * 0.01; c8[k * 5 + 4] = 0.1 }
}`,
  kernels: Object.fromEntries([[1, 'one section'], [2, 'two sections'], [4, 'four sections'], [8, 'eight sections']].flatMap(([ns, name]) => [
    [`${name}, state and coefficients in arrays`, arrays(ns, 'c8', 's8')],
    [`${name}, the coefficients in locals`, coeffsOnly(ns, 'c8', 's8')],
    [`${name}, the state in locals`, stateOnly(ns, 'c8', 's8')],
    [`${name}, both in locals`, locals(ns, 'c8', 's8')],
  ]).concat([
    ['eight sections written out, state and coefficients in arrays', stateFirst(8, 0, 'c8', 's8')],
    ['eight sections, the state of the first two in locals', stateFirst(8, 2, 'c8', 's8')],
    ['eight sections, the state of the first three in locals', stateFirst(8, 3, 'c8', 's8')],
    ['eight sections, the state of the first four in locals', stateFirst(8, 4, 'c8', 's8')],
    ['six sections written out, state and coefficients in arrays', stateFirst(6, 0, 'c8', 's8')],
    ['six sections, the state in locals', stateFirst(6, 6, 'c8', 's8')],
    ['a ring, its write index in an object\'s field', ringField],
  ]).concat([1, 4, 8, 16].flatMap(r => [
    [`${r} ring${r > 1 ? 's' : ''}, the write indices in an Int32Array`, ringsIn(r)],
    [`${r} ring${r > 1 ? 's' : ''}, the write indices in locals`, ringsLocal(r)],
  ]))),
}
