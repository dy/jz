import { readFileSync } from 'fs'
import { performance } from 'perf_hooks'
import { cpus } from 'os'
const bin = JSON.parse(readFileSync(new URL('./parts.bin.json', import.meta.url), 'utf8'))
console.log(cpus()[0].model, process.version, '(ns a probe: the same keys each pass, then other keys each pass)')
let s = 0x1234abcd | 0
const PASSES = 64
const seqs = Array.from({ length: PASSES }, () => { const a = new Int32Array(8192); for (let i = 0; i < 8192; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; a[i] = (s >>> 0) & 0x7fffffff } return a })
const kernels = Object.entries(bin).map(([name, b64]) => {
  const { exports: e } = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(b64, 'base64')), {})
  return { name, e, view: new Int32Array(e.memory.buffer), t: [Infinity, Infinity, Infinity, Infinity], sum: 0 }
})
const pass = (k, fresh, sums) => {
  let a = 0, b = 0, x = 0
  for (let p = 0; p < PASSES; p++) {
    k.view.set(seqs[fresh ? p : 0], 34224)
    let t = performance.now(); k.e.insert(p); a += performance.now() - t
    t = performance.now(); x = (x * 31 + k.e.lookup(p)) | 0; b += performance.now() - t
  }
  return [a, b, x]
}
for (const k of kernels) for (let i = 0; i < 12; i++) pass(k, i & 1)
const sums = [null, null]
for (let round = 0; round < 15; round++) for (const k of kernels) for (const fresh of [0, 1]) {
  const [a, b, x] = pass(k, fresh)
  if (sums[fresh] === null) sums[fresh] = x; else if (sums[fresh] !== x) throw Error(k.name + ' answers ' + x)
  k.t[fresh * 2] = Math.min(k.t[fresh * 2], a); k.t[fresh * 2 + 1] = Math.min(k.t[fresh * 2 + 1], b)
}
const per = 1e6 / (PASSES * 8192)
console.log(' '.repeat(12), 'insert  lookup | insert  lookup')
for (const k of kernels) console.log(k.name.padEnd(12), k.t.map((x, i) => (x * per).toFixed(3).padStart(6) + (i === 1 ? ' |' : '')).join('  '))
