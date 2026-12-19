// node probe-ts/run.mjs <rounds> <runner>:<file> ... : fresh processes in rotation; each process's last median_us
import { spawnSync } from 'node:child_process'
const [rounds, ...specs] = [+process.argv[2], ...process.argv.slice(3)]
const t = Object.fromEntries(specs.map(s => [s, []]))
for (let r = 0; r < rounds; r++) for (const s of (r % 2 ? [...specs].reverse() : specs)) {
  const [kind, f] = s.split(':')
  const o = spawnSync(process.execPath, ['--no-warnings', `bench/_lib/${kind === 'wasi' ? 'run-wasi.mjs' : 'run-jz-host.mjs'}`, f], { encoding: 'utf8' })
  const m = (o.stdout + o.stderr).match(/median_us=(\S+)/g)
  if (!m) { console.log(s, 'ERR', (o.stdout + o.stderr).slice(0, 400)); process.exit(1) }
  t[s].push(+m.at(-1).slice(10))
}
const med = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1] }
const base = t[specs[0]]
for (const s of specs) console.log(s.split('/').pop().padEnd(26), 'median', med(t[s]).toFixed(1).padStart(8), 'us', ' paired/first', med(t[s].map((x, i) => x / base[i])).toFixed(3), ' all', t[s].map(x => x.toFixed(0)).join(' '))
