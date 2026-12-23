// Short inner loops over arrays of settled lengths, a value of the outer round read beside each: what a loop costs to
// enter. Square products of 8, 16 and 64 in two orders of their loops (the element the inner loop multiplies by, and
// the cell it adds into), a matrix's rows of 8, 16 and 64 cells each under its row's gain, and a smoothing filter
// along such rows with a coefficient a row. A load read ahead of the inner loop is read once a round of the outer
// one, so a test of its address, where nothing proves it, shows here and nowhere else. (Every figure is a pass over
// 4,096: a product's own count of cells is another, and its ratio the reading.)
const gemm = (N, order) => `for (let i = 0; i < ${N}; i++) ` + (order === 'i k j'
  ? `for (let k = 0; k < ${N}; k++) { const s = a[i * ${N} + k]; for (let j = 0; j < ${N}; j++) c[i * ${N} + j] += s * b[k * ${N} + j] }`
  : `for (let j = 0; j < ${N}; j++) { let s = 0; for (let k = 0; k < ${N}; k++) s += a[i * ${N} + k] * b[k * ${N} + j]; c[i * ${N} + j] = s }`) + ' return c[5]'
const rows = (cols, decl, cell, out) => `${decl}for (let r = 0; r < ${4096 / cols}; r++) for (let i = 0; i < ${cols}; i++) { ${cell(`r * ${cols} + i`)} } return ${out}`
const gain = (cols) => rows(cols, '', at => `c[${at}] = b[${at}] * g[r]`, 'c[5]')
const smooth = (cols) => rows(cols, 'let y = 0; ', at => `y += (b[${at}] - y) * g[r]; c[${at}] = y`, 'y')
export default {
  n: 4096, reps: 400,
  pre: `const a = new Float64Array(4096), b = new Float64Array(4096), c = new Float64Array(4096), g = new Float64Array(1024)
export let init = () => { for (let i = 0; i < 4096; i++) { a[i] = (i % 7) * 0.001; b[i] = (i % 5) * 0.001; g[i & 1023] = 0.25 + (i % 3) * 0.125 } }`,
  kernels: {
    'product of 8, i k j': gemm(8, 'i k j'), 'product of 16, i k j': gemm(16, 'i k j'), 'product of 64, i k j': gemm(64, 'i k j'),
    'product of 8, i j k': gemm(8, 'i j k'), 'product of 16, i j k': gemm(16, 'i j k'),
    'a gain a row of 8': gain(8), 'a gain a row of 16': gain(16), 'a gain a row of 64': gain(64),
    'a filter a row of 8': smooth(8), 'a filter a row of 64': smooth(64),
  },
}
