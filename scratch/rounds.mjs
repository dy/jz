// node rounds.mjs <rounds> <a.wasm> … : alternating fresh processes, the median of each wasm's medians
import { execFileSync } from 'node:child_process'
const [rounds, ...files] = process.argv.slice(2)
const res = files.map(() => [])
for (let r = 0; r < +rounds; r++) files.forEach((f, i) => {
  const out = execFileSync(process.execPath, ['--no-warnings', new URL('run1.mjs', import.meta.url).pathname, f], { encoding: 'utf8' })
  const m = out.match(/median_us=(\d+) checksum=(\d+)/)
  res[i].push([+m[1], m[2]])
})
const med = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1] }
const base = med(res[0].map(x => x[0]))
files.forEach((f, i) => { const m = med(res[i].map(x => x[0])); console.log(f.split('/').pop().padEnd(16), 'median_us', m, (m / base).toFixed(3), 'rounds', res[i].map(x => x[0]).join(' '), 'cs', [...new Set(res[i].map(x => x[1]))].join(',')) })
