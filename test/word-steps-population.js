// A loop's copy whose names are words writes each step of one as the word's own assignment, and what reads the name after
// the step in the same statement reads it moved (src/compile/plan/integral-loops.js wordSteps). Where a step stands in an
// expression decides which reads it moves and on which rounds it runs at all: past an `&&`, in an arm of a choice, between
// two reads of the name, in an index, in a `try` a throw leaves. Each program steps a loop's counter or a cursor beside it
// in one of those places; Node has the answer.
import test from 'tst'
import { population, sampled } from './_population.js'

// The steps, by the way they go, and the places one stands in: `S` is the step, `N` the name, `C` a test of the round.
const STEPS = { 'N++': 1, '++N': 1, 'N += 2': 1, 'N--': -1, '--N': -1 }
const PLACES = [
  'C && (S)', 'C || (S)', 'C ? (S) : 0', 'C ? 0 : (S)', 'v += C ? (S) : 1', 'v += C && (S)', 'v += (S) + N', 'v += N + (S)', 'v += (S) * 3 + (S)',
  'xs[(S) & 63] = N', 'xs[N & 63] = (S)', 'v += xs[(S) & 63] + xs[N & 63]', 'v = C ? v + (S) : v - N', '(S), v += N', 'v += (C || (S)) ? N : 1',
  'if (C && (S)) v += N', 'if ((S) & 1) v += N; else v -= N', 'v += (C ? (S) : N) + N', 'v += [N, (S)][C ? 0 : 1]', 'C && (v += (S))',
  'C && (S) && (v += N)', '(C ? xs : ys)[(S) & 63] += N',
]
const TESTS = ['k & 1', 'k % 3 === 0', 'xs[k & 63] > 7']
// The loops: `st` steps the counter `c`, or a cursor `c` beside the counter.
const LOOPS = {
  'a cursor of a while': (st) => `let i = 0, c = m; while (i < n) { k++; ${st}; i++ } v += c * 1000`,
  'a cursor of a for': (st) => `let c = m; for (let i = 0; i < n; i++) { k++; ${st} } v += c * 1000`,
  'a counter, stepped again': (st, way) => way > 0 ? `let c = 0; while (c < n) { if (++k > 90) break; ${st}; if (k & 4) c++ } v += c * 1000`
    : `let c = n; while (c > 0) { if (++k > 90) break; ${st}; if (k & 4) c-- } v += c * 1000`,
  'a counter': (st, way) => way > 0 ? `let c = 0; while (c < n) { if (++k > 90) break; v++; ${st} } v += c * 1000`
    : `let c = n; while (c > 0) { if (++k > 90) break; v++; ${st} } v += c * 1000`,
}
const steps = Object.entries(LOOPS).flatMap(([loop, at], l) => Object.entries(STEPS).flatMap(([step, way], s) => PLACES.map((place, p) => {
  const st = place.replace(/C/g, `(${TESTS[(l + s + p) % 3]})`).replace(/S/g, step).replace(/N/g, 'c')
  return { name: `${loop}: ${st}`, args: [[0, 0], [7, 0], [20, 5], [33, -3], [9.5, 2]], src: `export let f = (n, m) => { const xs = new Uint8Array(64), ys = new Uint8Array(64)
  for (let q = 0; q < 64; q++) { xs[q] = q * 7; ys[q] = q * 5 }
  let v = 0, k = 0; ${at(st, way)}; let h = v
  for (let q = 0; q < 64; q++) h += xs[q] * (q + 1) + ys[q] * (q + 3)
  return h }` }
})))

// A step in a statement a throw may leave: what the handler, the cleanup and the code past the loop read of the name.
const THROWS = ['b[i++] = boom(v += 3, 2)', 'v += boom(i++, 2)', 'v += i++ + boom(v += 3, 2)', 'b[boom(i++, 2)] = i', 'i++; b[i & 31] = boom(v += 3, 2)', 'if (boom(i++, 2) & 1) v += i', '(v & 1) && boom(i++, 2)']
const TRIES = {
  'a try of the round': st => `while (i < n) { if (++k > 60) break; try { ${st} } catch (e) { h += i * 7 } }`,
  'a try of the round, its cleanup': st => `while (i < n) { if (++k > 60) break; try { ${st} } catch (e) { i++ } finally { h += i * 7 } }`,
  'a try around the loop': st => `try { while (i < n) { if (++k > 60) break; ${st} } } catch (e) { h += i * 7 }`,
  'a try around the loop, the step last': st => `try { while (i < n) { if (++k > 60) break; ${st.replace(/i\+\+/g, 'i')}; i++ } } catch (e) { h += i * 7 }`,
}
const thrown = Object.entries(TRIES).flatMap(([name, at]) => THROWS.map(st => ({ name: `${name}: ${st}`, args: [[0, 0], [7, 1], [20, 5], [31, -3]], src: `const boom = (x, w) => { if (w > 0) return boom(x, w - 1); if (x % 5 === 3) throw new Error('x'); return x }
export let f = (n, m) => { const b = new Uint8Array(32); let i = 0, v = m, k = 0, h = 0; ${at(st)}; for (let q = 0; q < 32; q++) h += b[q] * (q + 1); return h + i * 1000 + v }` })))

test(sampled('a step stands where the round makes it'), () => population('steps', steps, { configs: [0, 2, 'size', 'speed'], chunk: 12 }))
test(sampled('a step in a statement a throw leaves'), () => population('thrown', thrown, { configs: [0, 2, 'size', 'speed'], own: ['boom'], chunk: 7 }))
