// A delay line over a buffer whose length the program reads where it runs (a module binding `init` assigns), so
// no pass holds it above zero: the cursor's wrap by a remainder, taps a distance behind it (a literal's, and one
// the module holds), a ring of a count the module holds, and beside them the spelling that needs no such
// knowledge. 4,096 elements a call.
const line = (body) => `const b = buf, len = b.length; let w = W, s = 0; for (let i = 0; i < N; i++) { ${body} } W = w; return s`
export default {
  n: 4096, reps: 1500,
  pre: `const N = 4096
let buf = new Float64Array(8), W = 0, D = 3, C = 5
const x = new Float64Array(N)
export let init = () => { buf = new Float64Array(441); W = 0; D = 100; C = 441; for (let i = 0; i < N; i++) x[i] = (i * 7 % 13) - 6 }`,
  kernels: {
    'w = (w + 1) % len': line('s += b[w]; b[w] = x[i]; w = (w + 1) % len'),
    'b[(w + len - 3) % len]': line('const y = b[(w + len - 3) % len]; b[w] = x[i] + y * 0.5; w = (w + 1) % len; s += y'),
    'b[(w - D + len) % len]': line('const y = b[(w - D + len) % len]; b[w] = x[i] + y * 0.5; w = (w + 1) % len; s += y'),
    'w = (w + 1) % C': `const b = buf, c = C; let w = W, s = 0; for (let i = 0; i < N; i++) { s += b[(w + 5) % c]; b[w] = x[i]; w = (w + 1) % c } W = w; return s`,
    'w++; if (w >= len) w = 0': line('let r = w - 3; if (r < 0) r += len; const y = b[r]; b[w] = x[i] + y * 0.5; w++; if (w >= len) w = 0; s += y'),
  },
}
