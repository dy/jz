#!/usr/bin/env node
// The rows of test/native-costs.json, by which the core and the generated suite are cut over
// machines and processes, from CI's own runs: every slice there prints what its files took
// (test/index.js --slice --costs).
//
//   node scripts/suite-costs.mjs <run id> <run id>...     runs of test.yml, the newest first, read through gh
//
// One runner is twice as slow as another, and test/_jobs.js costsOf tells a slice's files from
// its machine by two runs of different commits, whose slices are cut elsewhere. A file's
// seconds are the greater of its CPU's and the wall's, since one that starts processes of its
// own waits for what they spend. A row is written where two runs timed its every file, with
// the files of the newest; the others stay as they were.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { costsOf } from '../test/_jobs.js'
import { formatCosts } from './test-tasks.mjs'

const runs = process.argv.slice(2)
if (runs.length < 2 || runs.some(r => !/^\d+$/.test(r))) { console.error('usage: node scripts/suite-costs.mjs <run id> <run id>...'); process.exit(2) }
const TABLE = new URL('../test/native-costs.json', import.meta.url), table = JSON.parse(readFileSync(TABLE, 'utf8'))
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit'] })

// row -> a run's slices, newest run first
const rows = {}
for (const run of runs) {
  const { headSha, jobs } = JSON.parse(gh('run', 'view', run, '--json', 'headSha,jobs')), seen = {}
  for (const { name, databaseId } of jobs.filter(j => /^(core|generated) \(\w+\) \d+\/\d+$/.test(j.name))) {
    const [, row, files, times] = gh('api', `repos/{owner}/{repo}/actions/jobs/${databaseId}/logs`).match(/# costs (\S+) (\d+) (\{.*\})/) ?? []
    if (!row) { console.error(`${run} ${name}: printed no times`); continue }
    const of = seen[row] ??= { run, commit: headSha.slice(0, 9), files: +files, slices: [] }
    of.slices.push(JSON.parse(times))
  }
  for (const [row, of] of Object.entries(seen)) {
    const timed = new Set(of.slices.flatMap(Object.keys)).size
    if (timed === of.files) (rows[row] ??= []).push(of)
    else console.error(`${run} ${row}: ${timed} of ${of.files} files timed, not read`)
  }
}

for (const [row, read] of Object.entries(rows)) {
  if (new Set(read.map(r => r.commit)).size < 2) { console.error(`${row}: whole at one commit alone, not written`); continue }
  const old = table.runs[row] ?? table.runs[`${row.split('-')[0]}-default`]
  const before = Object.fromEntries(Object.entries(old?.files ?? {}).map(([f, [s]]) => [f, s]))
  const cost = costsOf(read.flatMap(r => r.slices).map(slice => Object.fromEntries(Object.entries(slice).map(([f, [cpu, , , wall]]) => [f, Math.max(cpu, wall)]))), before)
  const newest = Object.assign({}, ...read[0].slices)
  const files = Object.fromEntries(Object.entries(newest).map(([f, [, tests, assertions]]) => [f, [Math.round(cost[f] * 10) / 10, tests, assertions]]))
  const measured = `${new Date().toISOString().slice(0, 10)}, by scripts/suite-costs.mjs from ${read.map(r => `run ${r.run} at ${r.commit}`).join(', ')}, on the scale of the row before`
  table.runs[row] = { measured, files }
  const sum = Object.values(files).reduce((a, [s]) => a + s, 0), was = Object.values(before).reduce((a, s) => a + s, 0)
  console.log(`${row}: ${Object.keys(files).length} files, ${Math.round(sum)} seconds (${Object.keys(before).length} files, ${Math.round(was)} before)`)
}
table.runs = Object.fromEntries(Object.entries(table.runs).sort(([a], [b]) => a < b ? -1 : 1))
writeFileSync(TABLE, formatCosts(table))
