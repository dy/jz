// times <name>.a.wasm against <name>.b.wasm for each name, as the bench runs a jz module (bench/_lib/run-jz-host.mjs),
// a and b in turn round after round, one process at a time: each side's median, the median of b over a by round,
// and both checksums (they must agree).   node pairs.mjs <jz root> <rounds> <name>...
import { spawnSync } from 'node:child_process'
const dir = import.meta.dirname, [root, rounds, ...names] = process.argv.slice(2)
const median = a => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b[b.length >> 1] }
const once = (file) => {
  const o = spawnSync(process.execPath, [`${root}/bench/_lib/run-jz-host.mjs`, file], { encoding: 'utf8', timeout: 300000 }).stdout ?? ''
  const last = o.split('\n').filter(l => l.startsWith('median_us=')).pop()
  return last ? { us: Number(last.match(/median_us=(\S+)/)[1]), sum: last.match(/checksum=(\S+)/)[1] } : { us: NaN, sum: 'ERR' }
}
for (const name of names) {
  const a = [], b = [], sums = new Set()
  for (let r = 0; r < Number(rounds); r++) for (const side of r % 2 ? ['b', 'a'] : ['a', 'b']) {
    const t = once(`${dir}/${name}.${side}.wasm`); (side === 'a' ? a : b)[r] = t.us; sums.add(t.sum)
  }
  console.log(name.padEnd(16), 'a', median(a), 'b', median(b), 'b/a', median(b.map((u, r) => u / a[r])).toFixed(4), 'checksums', [...sums].join('|'))
}
