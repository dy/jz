// Two module bindings name two buffers only when each holds arrays of its own:
// every write an allocation of a length or a list (plan/literals.js
// analyzeFreshTypedGlobals). Then a loop that stores through one reads the
// other's invariant elements once (optimize/licm.js), and a function reads such
// a fixed cell at its entry (optimize/globals.js). A binding assigned another's
// array, or a view of its buffer, is that buffer: its stores reach the reads.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import parseWat from 'watr/parse'
import { belowOpt, levels } from './_matrix.js'
import { funcWat, oracle, wat, jz } from './util.js'

test('buffer alias: a binding assigned another array, or a view of its buffer, is that buffer', () => {
  for (const init of ['b = a', 'b = new Float64Array(a.buffer)', 'b = a.subarray(0)']) {
    const src = `let a = new Float64Array(4), b = new Float64Array(4)
      export let init = () => { ${init} }
      export let run = (n) => { let s = 0; for (let i = 0; i < n; i++) { b[1] = i; s += a[1] } return s }`
    for (const optimize of levels(0, 2, 'speed')) {
      const got = jz(src, { optimize }).exports, host = oracle(src)
      got.init(); host.init()
      is(got.run(10), host.run(10), `O${optimize} ${init}`)
    }
  }
})

// The statements of an imported module bind as the program's own do. (Before the walk read them, every array
// an imported module made counted as a buffer of its own: 72 of 160 answers of programs like these were wrong,
// at the default tier, at level 2 and at 'speed', a sum of 0 for 45.)
test('buffer alias: two arrays an imported module exports over one buffer are one buffer', () => {
  const MADE = {
    'a subarray': 'b = new Float64Array(8); export const a = b.subarray(0, 4)',
    'two views of a buffer': 'b = new Float64Array(w); export const a = new Float64Array(w)',
    'views at a byte offset': 'b = new Float64Array(w, 0, 8); export const a = new Float64Array(w, 0, 4)',
    'another name': 'b = new Float64Array(8); export const a = b',
    'a choice': 'b = new Float64Array(8); export const a = b.length > 4 ? b : new Float64Array(8)',
    'an answer': 'b = new Float64Array(8); export const a = same(b)',
    'words over a buffer': 'b = new Int32Array(w); export const a = new Int32Array(w)',
  }
  const LOOPS = {
    first: 'b[i & 3] = s + 10; s += a[2]', second: 'a[i & 3] = s + 10; s += b[2]', named: 'b[2] += 1; s += a[k]',
    kept: 'b[1] = b[1] * 0.5 + i; s += a[i & 3]', keptBack: 'a[1] = a[1] * 0.5 + i; s += b[i & 3]',
  }
  const run = Object.entries(LOOPS).map(([name, body]) => `export const ${name} = (n, k) => { let s = 0; for (let i = 0; i < n; i++) { ${body} } return s }`).join('\n')
  for (const [name, made] of Object.entries(MADE)) {
    const m = `const w = new ArrayBuffer(128), same = (x) => x\nexport const ${made}`
    for (const optimize of levels(0, 2, true, 'size')) {
      const got = jz(`import { a, b } from './m.js'\n${run}`, { modules: { './m.js': m }, optimize }).exports
      const host = oracle(`${m.replaceAll('export ', '')}\n${run}`)
      for (const f of Object.keys(LOOPS)) is(got[f](9, 2), host[f](9, 2), `${name}, ${f}, at ${optimize}`)
    }
  }
})

test('buffer alias: a loop storing to one array reads the invariant elements of another once', () => {
  // (a palette over a row-major image, as a gallery page shades its cells)
  const src = `let W = 0, H = 0, px, cell, th = new Float64Array(6)
    export let resize = (w, h) => { W = w; H = h; px = new Uint32Array(w * h); cell = new Float32Array(w * h)
      for (let i = 0; i < w * h; i++) cell[i] = (i % 7) / 6; return px }
    export let theme = (r, g) => { th[0] = r; th[3] = g }
    export let frame = () => {
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        let v = cell[y * W + x]
        px[y * W + x] = (255 << 24) | ((th[0] + (th[3] - th[0]) * v) | 0)
      }
      return px[W * H - 1] + px[W]
    }`
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    for (const m of [got, host]) { m.resize(23, 9); m.theme(10, 250) }
    is(got.frame(), host.frame(), `O${optimize} frame`)
  }
  if (belowOpt(2)) return
  const loops = []
  const walk = n => { if (!Array.isArray(n)) return; if (n[0] === 'loop') loops.push(n); n.forEach(walk) }
  walk(parseWat(funcWat(wat(src, { optimize: 'speed' }), 'frame')))
  const has = (n, op) => Array.isArray(n) && (n[0] === op || n.some(c => has(c, op)))
  const inner = loops.filter(l => !l.slice(1).some(c => has(c, 'loop')))
  ok(inner.length && inner.every(l => !has(l, 'f64.load')), 'no element of th is read in a row loop')
})

test('buffer alias: an array the module makes past its own loop and its own calls is there for a function that runs after', () => {
  const src = `const table = new Float64Array(8)
    for (let i = 0; i < 8; i++) table[i] = i / 3
    const early = (n) => later === undefined ? -1 : later[n & 3]
    export const before = early(1)
    const gain = new Float64Array(4), out = new Float64Array(8)
    var later = new Float64Array(4)
    export const set = (k, v) => { gain[k & 3] = v; later[k & 3] = v + 1; return early(k) }
    export const f = (k, n) => { for (let i = 0; i < n; i++) out[i] = gain[k & 3] * i + table[k & 7]; return out[3] }
    export const g = (k, n) => { for (let i = 0; i < n; i++) out[i] = later[k & 3] * i; return out[5] }`
  for (const optimize of levels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports, host = oracle(src)
    is(+got.before, host.before, 'read before it was made')
    for (const [k, v] of [[1, 2.5], [2, 7]]) for (const m of ['set', 'f', 'g']) is(got[m](k, v), host[m](k, v), `${m}(${k}, ${v}) at ${optimize}`)
  }
  if (belowOpt(2)) return
  // (the address of an array's header is asked whether there is one: `out - 8 != -8`)
  is([...funcWat(wat(src, { optimize: 'speed' }), 'f').matchAll(/i32\.const -8\)/g)].length, 0, 'no array is asked whether it is there')
})
