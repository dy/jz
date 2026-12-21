// A float carried through a remainder by a constant: an oscillator's phase, a table's position, the remainder
// that is never negative, a phase its data moves, a generator's draw in numbers; and remainders of what the data
// holds, which no wrap is, one of them stored a lane's width at a time. A remainder is written `%` and `%=`. 65,536 rounds, the data pseudo-random in -1..1.
export default {
  n: 65536, reps: 100,
  pre: `const N = 65536
const x = new Float64Array(N)
const y = new Float64Array(N)
export let init = () => { let s = 12345; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) >>> 0; x[i] = s / 2147483648 - 1 } }`,
  kernels: {
    'ph = (ph + inc) % 1': 'let ph = 0, s = 0; const inc = 0.01234; for (let i = 0; i < N; i++) { s += ph; ph = (ph + inc) % 1 } return s',
    'ph = (ph + 3.7) % 4096': 'let ph = 0, s = 0; for (let i = 0; i < N; i++) { s += ph; ph = (ph + 3.7) % 4096 } return s',
    'ph += 3.7; ph = ph % 4096': 'let ph = 0, s = 0; for (let i = 0; i < N; i++) { s += ph; ph += 3.7; ph = ph % 4096 } return s',
    'ph += 3.7; ph %= 4096': 'let ph = 0, s = 0; for (let i = 0; i < N; i++) { s += ph; ph += 3.7; ph %= 4096 } return s',
    'ph += inc; ph = ph % 1': 'let ph = 0, s = 0; const inc = 0.01234; for (let i = 0; i < N; i++) { s += ph; ph += inc; ph = ph % 1 } return s',
    'ph += inc; ph %= 1': 'let ph = 0, s = 0; const inc = 0.01234; for (let i = 0; i < N; i++) { s += ph; ph += inc; ph %= 1 } return s',
    'ph = ((ph - inc) % 1 + 1) % 1': 'let ph = 0, s = 0; const inc = 0.01234; for (let i = 0; i < N; i++) { s += ph; ph = ((ph - inc) % 1 + 1) % 1 } return s',
    'ph = (ph + inc * (1 + x[i] / 2)) % 1': 'let ph = 0, s = 0; const inc = 0.01234; for (let i = 0; i < N; i++) { s += ph; ph = (ph + inc * (1 + x[i] / 2)) % 1 } return s',
    'ph = (ph + x[i]) % 1, half its steps a wrap': 'let ph = 0, s = 0; for (let i = 0; i < N; i++) { s += ph; ph = (ph + x[i]) % 1 } return s',
    's = (s * 1103515245 + 12345) % 2147483648': 'let s = 1, t = 0; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) % 2147483648; t += s } return t',
    'v % 1 of the data': 'let s = 0; for (let i = 0; i < N; i++) { const v = x[i] * 3; s += v % 1 } return s',
    'let v = x[i] * 3; if (v > 1) v = v % 1': 'let s = 0; for (let i = 0; i < N; i++) { let v = x[i] * 3; if (v > 1) v = v % 1; s += v } return s',
    'let v = x[i] * 3; v %= 1': 'let s = 0; for (let i = 0; i < N; i++) { let v = x[i] * 3; v %= 1; s += v } return s',
    'let v = x[i] * 9000; v %= 4096': 'let s = 0; for (let i = 0; i < N; i++) { let v = x[i] * 9000; v %= 4096; s += v } return s',
    'y[i] = (x[i] * 9000) % 7': 'for (let i = 0; i < N; i++) y[i] = (x[i] * 9000) % 7; return y[N - 1] + y[N >> 1]',
    'v % 4096 of the data': 'let s = 0; for (let i = 0; i < N; i++) { const v = x[i] * 9000; s += v % 4096 } return s',
  },
}
