// spmv's speed build beside the builds with one of watr's passes off (optimize.watr = { <pass>: false }) and watr off,
// each run as the bench runs a jz module (bench/_lib/run-jz-host.mjs), the builds in turn round after round, one
// process at a time: each build's median over the rounds, and the median of its time over plain's of the same round.
//   node run.mjs <jz root> [rounds=7]
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const dir = import.meta.dirname, [root, rounds = 7] = process.argv.slice(2)
const builds = readdirSync(dir).filter(f => f.endsWith('.wasm')).map(f => f.slice(0, -5)).sort((a, b) => (b === 'plain') - (a === 'plain'))
const us = Object.fromEntries(builds.map(b => [b, []])), sums = {}
const median = a => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b[b.length >> 1] }
for (let r = 0; r < rounds; r++) for (let k = 0; k < builds.length; k++) {
  const b = builds[(k + r) % builds.length]
  const o = spawnSync(process.execPath, [`${root}/bench/_lib/run-jz-host.mjs`, `${dir}/${b}.wasm`], { encoding: 'utf8', timeout: 180000 }).stdout ?? ''
  const last = o.split('\n').filter(l => l.startsWith('median_us=')).pop()
  us[b][r] = last ? Number(last.match(/median_us=(\S+)/)[1]) : NaN
  sums[b] = last?.match(/checksum=(\S+)/)?.[1]
}
for (const b of builds) console.log(b.padEnd(12), 'median', median(us[b]), 'over plain', median(us[b].map((u, r) => u / us.plain[r])).toFixed(4), 'checksum', sums[b], JSON.stringify(us[b]))
