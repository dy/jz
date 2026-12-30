#!/usr/bin/env node
// What the quick tier sees. Its files (QUICK, test/_suites.js), a process a file, under each
// fault of test/_mutations.js FAULTS: every fault must fail one of them, and with no fault
// (`none`) every file passes. A tier is chosen by the same run over more files: the cheapest
// that see each fault.
//
//   node scripts/quick-faults.mjs [fault or none]... [--files=a,b,...] [--jobs=N]
import { FAULTS } from '../test/_mutations.js'
import { QUICK } from '../test/_suites.js'
import { positiveInteger, runTasks, suiteJobs } from './test-tasks.mjs'

const args = process.argv.slice(2), given = name => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const files = given('files')?.split(',') ?? [...QUICK], named = args.filter(a => !a.startsWith('--'))
const faults = named.length ? named : ['none', ...Object.keys(FAULTS)]
for (const f of faults) if (f !== 'none' && !FAULTS[f]) { console.error(`quick-faults: no fault '${f}'; have ${Object.keys(FAULTS).join(', ')}`); process.exit(2) }
const jobs = suiteJobs(given('jobs') && positiveInteger(given('jobs'), '--jobs'), files.length)

const said = []
for (const fault of faults) {
  const mutant = fault === 'none' ? [] : ['--import', './test/_mutant.mjs']
  const ran = await runTasks(files.map(name => ({
    name, timeout: 300_000, args: [...mutant, 'test/index.js', name],
    env: { JZ_TEST_JOBS: '1', JZ_MUTANT_EDITS: fault === 'none' ? null : JSON.stringify(FAULTS[fault]) },
  })), { jobs })
  const failed = ran.filter(r => r.code).map(r => r.name)
  said.push([fault, fault === 'none' ? !failed.length : failed.length > 0, failed])
}
for (const [fault, seen, failed] of said) console.log(`${seen ? 'ok  ' : 'FAIL'} ${fault}: ${failed.join(' ') || 'no file fails'}`)
process.exit(said.every(([, seen]) => seen) ? 0 : 1)
