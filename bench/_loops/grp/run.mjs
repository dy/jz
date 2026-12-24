import { readFileSync, existsSync } from 'fs'
import { performance } from 'perf_hooks'
import { cpus } from 'os'
const bin = JSON.parse(readFileSync(new URL('./whole.bin.json', import.meta.url), 'utf8'))
const only = process.argv[2] ? new RegExp(process.argv[2]) : null
console.log(cpus()[0].model, process.version)
const keysOf = (view, s) => { for (let i = 0; i < 8192; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; view[34224 + i] = (s >>> 0) & 0x7fffffff } return s }
const kernels = Object.entries(bin).filter(([k]) => !only || only.test(k)).map(([name, b64]) => {
  const inst = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(b64, 'base64')), {})
  return { name, run: inst.exports.run, view: new Int32Array(inst.exports.memory.buffer), same: Infinity, fresh: Infinity, sum: 0 }
})
for (const k of kernels) { keysOf(k.view, 0x1234abcd | 0); for (let i = 0; i < 30; i++) k.sum = k.run(0, 0, 0) }
for (let round = 0; round < 7; round++) for (const k of kernels) {
  keysOf(k.view, 0x1234abcd | 0)
  for (let i = 0; i < 4; i++) { const t = performance.now(); const s = k.run(0, 0, 0); k.same = Math.min(k.same, performance.now() - t); if (s !== k.sum) throw Error(k.name + ' answers ' + s) }
}
const per = 1e6 / (60 * 16384)
for (const k of kernels) console.log(k.name.padEnd(24), (k.same * per).toFixed(3), 'ns a probe', k.sum)
