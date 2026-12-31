import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { suiteArgs, suiteOf, splits, SUITES, QUICK, dividesLevels } from './_suites.js'
import { shards, plan, arcs, slices, measured, estimated, costsOf } from './_jobs.js'
import { sharedKernel, kernelHash } from './_shared-kernel.js'
import { collector } from './_gc.js'
import { compareRows, memoryGrown, otherPrograms, sizeBands, tiersApart, uncounted, workGrown } from '../scripts/bench-bytes.mjs'
import { linkModules, runTasks, runOnTree, runBeside, suiteJobs, matrixTasks, invariantTask, extendedTasks, landingTasks, timed, cpuSeconds, landingVerdict, landingRecord, legEnv, legOf } from '../scripts/test-tasks.mjs'

const root = join(import.meta.dirname, '..')
const clean = env => Object.fromEntries(Object.entries({ ...process.env, ...legEnv(env) }).filter(([, v]) => v != null))
const list = (suite, env) => {
  const r = spawnSync(process.execPath, ['test/index.js', '--list', `--suite=${suite}`], { cwd: root, env: clean(env), encoding: 'utf8', timeout: 30000 })
  if (r.error || r.status !== 0) throw Error(r.error?.message || r.stderr)
  return r.stdout.trim().split('\n').filter(Boolean)
}

test('test suites: every file has exactly one owner, and listing compiles nothing', () => {
  const all = list('all'), owned = SUITES.flatMap(s => list(s))
  is(owned.length, all.length)
  is(new Set(owned).size, all.length)
  is(owned.toSorted(), all.toSorted())
  for (const name of list('core')) is(suiteOf(name), 'core')
  for (const name of ['self-compile', 'self-checkpoint', 'kernel-oracle', 'kernel-parity']) is(suiteOf(name), 'bootstrap')
  for (const name of ['fuzz', 'wat-invariants', 'perf-ratchet']) is(suiteOf(name), 'generated')
  const hosted = list('all', { JZ_TEST_TARGET: 'jz.wasm', JZ_KERNEL: '/no-kernel-listing-must-not-read' })
  ok(hosted.includes('fuzz') && hosted.includes('wat-invariants'), 'hosted suite retains the generated checks')
  ok(!hosted.some(n => suiteOf(n) === 'bootstrap'), 'no recursive bootstrap test registration')
})

// A file named in no list runs nowhere and says nothing of it (test/byte-reads.js, written 2026-12-26 and never run).
test('test suites: every test file is in one, or is a gate that runs by itself', () => {
  const alone = ['bench', 'bench-claims', 'bench-merge', 'ecosystem-perf', 'self-compile-perf', 'test262', 'test262-builtins', 'test262-out', 'three']
  const support = ['index', 'kernel-target', 'util']   // (what the others import or are run by)
  const files = readdirSync(join(root, 'test')).filter(f => f.endsWith('.js') && f[0] !== '_').map(f => f.slice(0, -3)), listed = new Set(list('all'))
  is(files.filter(f => !listed.has(f)).sort().join(), [...alone, ...support].sort().join())
})

test('quick tier: a few of core\'s files, run by --suite=quick, within its budget', () => {
  const core = list('core'), quick = list('quick')
  is(quick, core.filter(f => QUICK.has(f)), 'core\'s files, in the suite\'s order')
  is(quick.length, QUICK.size, 'each name a core file the default leg runs')
  const { files } = JSON.parse(readFileSync(join(root, 'test/native-costs.json'), 'utf8')).runs['core-default']
  const cost = quick.reduce((sum, f) => sum + (files[f]?.[0] ?? Infinity), 0)
  ok(cost <= 600, `${Math.round(cost)} CPU seconds on the default leg's row, of 600: under two minutes at 8 jobs`)
})

test('test suites: explicit files and full sweeps remain available; invalid options fail', () => {
  is(suiteArgs(['test/dyn-keys.js', '--list']), { suite: 'core', list: true, files: ['dyn-keys'], jobs: undefined, costs: false, slice: undefined, legLevels: false, touched: undefined })
  is(suiteArgs(['--suite=generated', '--leg-levels']).legLevels, true)
  throws(() => suiteArgs(['--leg-levels', 'limits']), /--leg-levels/)
  is(suiteArgs(['--jobs=4']).jobs, 4)
  is(suiteArgs(['--costs']).costs, true)
  is(suiteArgs(['--slice=2/3']).slice, [2, 3])
  is(suiteArgs([], true).suite, 'all')
  is(suiteArgs(['--suite=quick']).suite, 'quick')
  is(suiteArgs(['--touched=main', '--list']).touched, 'main')
  for (const args of [['--touched=main', 'limits'], ['--touched=main', '--suite=core'], ['--touched=main', '--jobs=2'], ['--touched=main', '--touched=x'], ['--touched=']]) throws(() => suiteArgs(args), undefined, args.join(' '))
  for (const args of [['--suite=nope'], ['--suite=core', '--suite=all'], ['--unknown'], ['math', 'math.js'], ['--jobs=0'], ['--jobs='], ['--jobs=2', '--jobs=3'],
    ['--slice=0/3'], ['--slice=4/3'], ['--slice=1'], ['--slice=1/0'], ['--slice=1/2', '--slice=2/2']]) throws(() => suiteArgs(args))
  const source = `import { ownedLevels } from './test/_matrix.js'; console.log(JSON.stringify(ownedLevels(0, 2, 'speed', 'size')))`
  const values = env => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: root, env: clean(env), encoding: 'utf8', timeout: 30000 })
    if (r.status !== 0) throw Error(r.stderr)
    return JSON.parse(r.stdout)
  }
  is(values({}), [2, 'size'])
  is(values({ JZ_TEST_OPTIMIZE: '0' }), [0])
  is(values({ JZ_TEST_OPTIMIZE: '3' }), ['speed'])
  for (const env of [{ JZ_TEST_HOST: 'wasi' }, { JZ_TEST_TARGET: 'jz.wasm' }, { JZ_TEST_SWEEP: '1' }])
    is(values(env), [0, 2, 'speed', 'size'], 'explicit sweeps retain all host/profile combinations')
  is(matrixTasks().length, 4)
  is(matrixTasks()[2].env.JZ_DEBUG_INVARIANTS, undefined, 'test:matrix runs level 3 plain')
  is(matrixTasks('core', { armed: true })[2], invariantTask(), 'armed, the matrix runs the invariant leg in its place')
  is(extendedTasks().filter(t => t.name.startsWith('generated')).length, 2)
  // The battery runs level 3 armed and never plain: the two compile the same bytes. The landing
  // check runs the quick tier there, armed too.
  const battery = args => {
    const r = spawnSync(process.execPath, ['scripts/battery.mjs', ...args, '--list'], { cwd: root, env: clean(), encoding: 'utf8', timeout: 30000 })
    if (r.status !== 0) throw Error(r.stderr)
    return r.stdout.trim().split('\n').map(line => line.split(':')[0])
  }
  for (const args of [['fast'], []]) {
    const names = battery(args)
    ok(names.includes('core-invariants') && !names.includes('core-opt3'), `battery ${args.join(' ')}: ${names.join(', ')}`)
  }
  ok(battery([]).includes('integration-invariants') && !battery([]).includes('integration-opt3'), 'the full battery runs integration at level 3 armed only')
  is(battery(['landing']), ['listings', 'lint', 'audit', 'quick', 'quick-invariants', 'touched', 'touched-wasi', 'bench-base', 'bench-bytes'],
    'the landing check: the listings, lint, the file audit, the quick tier at the default level and at level 3 armed, the change\'s own files under the levels and under WASI, the base\'s bench bytes, the bench bytes')
  is(battery(['landing', '--leg=quick,lint', '--beside']), ['quick', 'lint'], 'the landing check a part at a time (.github/workflows/landing.yml)')
  const legsOf = readFileSync(join(root, '.github/workflows/landing.yml'), 'utf8').match(/legs: \[(.*)\]/)[1].split(/[',\s]+/).filter(Boolean)
  is(legsOf.toSorted(), battery(['landing']).toSorted(), 'CI\'s form of the landing check runs every leg of it')
  // the legs' names, the keys of test/native-costs.json
  is([...matrixTasks(), invariantTask()].map(t => legOf(t.env)), ['default', 'opt0', 'opt3', 'wasi', 'opt3-invariants'])
  is(legOf({ JZ_TEST_OPTIMIZE: '0', JZ_TEST_HOST: 'wasi', JZ_TEST_SWEEP: '1' }), 'opt0-wasi-sweep')
  is([legOf({ JZ_TEST_SAMPLE: '4' }), legOf({ JZ_TEST_HOST: 'wasi', JZ_TEST_SAMPLE: '4' }), legOf({ JZ_TEST_SAMPLE: '1' })], ['sample4', 'wasi-sample4', 'default'])
  // --costs times whole native files: a grep or the kernel is refused before anything loads
  for (const env of [{ TST_GREP: 'x' }, { JZ_TEST_TARGET: 'jz.wasm', JZ_KERNEL: '/no-kernel-listing-must-not-read' }]) {
    const r = spawnSync(process.execPath, ['test/index.js', '--list', '--costs'], { cwd: root, env: clean(env), encoding: 'utf8', timeout: 30000 })
    ok(r.status !== 0 && r.stderr.includes('--costs'), JSON.stringify(env))
  }
})

test('landing check: a leg runs again in a copy of a commit\'s tree, its node_modules linked in', async () => {
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim()
  const logDir = mkdtempSync(join(tmpdir(), 'jz-tree-test-'))
  try {
    const probe = "const fs = require('fs'); fs.accessSync('package.json'); fs.accessSync('node_modules/tst'); if (fs.existsSync('.git')) process.exit(3)"
    // (the bench-bytes leg names its base by a ref: it failed in the copy, and the leg stayed held to the record)
    const ref = `const r = require('child_process').spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }); process.exit(r.stdout.trim() === '${sha}' ? 0 : 4)`
    const [r, bad, asks] = await runOnTree([{ name: 'probe', args: ['-e', probe] }, { name: 'bad', args: ['-e', 'process.exit(2)'] }, { name: 'asks', args: ['-e', ref] }], sha, { root, logDir, timeout: 60_000 })
    is([r.code, bad.code, asks.code], [0, 2, 0], 'the commit\'s files, the checkout\'s modules, no repository, a ref answered by the checkout\'s')
    is([r.cpu, bad.cpu], [null, null], 'an untimed task, a failed one: no CPU seconds')
    // beside the base: each waits for the other's file, so in turn neither would pass
    const meet = `const fs = require('fs'), own = fs.existsSync('.git') ? 'ours' : 'base', other = own === 'ours' ? 'base' : 'ours', at = n => ${JSON.stringify(logDir)} + '/met-' + n
fs.writeFileSync(at(own), process.env.JZ_TEST_JOBS + ' of ' + process.env.JZ_TEST_TIMEOUT); const end = Date.now() + 20000
while (!fs.existsSync(at(other))) if (Date.now() > end) process.exit(5); else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)`
    const [met, half] = await runBeside([timed({ name: 'meet', args: ['-e', meet] }), timed({ name: 'half', args: ['-e', "process.exit(require('fs').existsSync('.git') ? 0 : 2)"] })], sha, { root, logDir, timeout: 60_000, jobs: '6' })
    ok(met.every(s => s > 0), `the two trees at the same time, each with its CPU seconds: ${met}`)
    is(['ours', 'base'].map(n => readFileSync(join(logDir, `met-${n}`), 'utf8')), ['3 of 60000', '3 of 60000'], 'half the processes each, a process with the leg\'s own time')
    ok(half[0] > 0 && half[1] === null, 'a run that failed on one tree leaves no CPU seconds')
  } finally { rmSync(logDir, { recursive: true, force: true }) }
})

test('landing check: a commit whose lock names other packages runs on its own', () => {
  // the pin of a parser: the base's text read by the new one failed its quick tier, and the leg was held to the record
  const at = mkdtempSync(join(tmpdir(), 'jz-lock-test-')), tree = (name, version, link) => {
    const dir = join(at, name)
    mkdirSync(join(dir, 'dep'), { recursive: true })
    writeFileSync(join(dir, 'dep/package.json'), JSON.stringify({ name: 'dep', version: '1.0.0' }))
    const own = { name: 'base', version, ...link && { dependencies: { dep: 'file:dep' } } }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(own))
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ name: 'base', version, lockfileVersion: 3, requires: true,
      packages: { '': own, ...link && { dep: { version: '1.0.0' }, 'node_modules/dep': { resolved: 'dep', link: true } } } }))
    return dir
  }
  try {
    const root = tree('root', '2.0.0'), same = tree('same', '1.0.0'), other = tree('other', '1.0.0', true)
    mkdirSync(join(root, 'node_modules'))
    linkModules(root, same)
    ok(lstatSync(join(same, 'node_modules')).isSymbolicLink(), 'another version of the tree itself: the checkout\'s')
    linkModules(root, other)
    ok(!lstatSync(join(other, 'node_modules')).isSymbolicLink() && readFileSync(join(other, 'node_modules/dep/package.json'), 'utf8').includes('"dep"'), 'other packages: its own')
  } finally { rmSync(at, { recursive: true, force: true }) }
})

test('landing check: a leg fails on its tests, past its budget at its count of processes or with none; the quarter of an hour is a target', () => {
  is(timed({ name: 'x', args: ['a.js'] }).args, ['-p', process.execPath, 'a.js'])
  is(timed({ name: 'x', command: 'npm', args: ['run', 'lint'] }), { name: 'x', command: '/usr/bin/time', args: ['-p', 'npm', 'run', 'lint'] })
  // GNU's `time -p` and macOS's, and the last report where a leg's own output holds one
  is(cpuSeconds('ok 1\nreal 9.5\nuser 1.25\nsys 0.5\n'), 1.75)
  is(cpuSeconds('real         2.00\nuser         0.90\nsys          0.10\nuser 7\nsys 1\n'), 8)
  is(cpuSeconds('not ok 1\n'), null)
  const legs = { a: [100, 60], b: [100, 60], c: [100, 60], e: [100, 60], g: [0, 1] }
  const record = { 4: { sample: 4, legs }, 8: { sample: 4, legs: { a: [500, 60] } } }, at4 = { jobs: '4', sample: '4' }
  const { rows, wall, reasons, targets } = landingVerdict([
    { name: 'a', code: 0, wall: 1000, cpu: 135 }, { name: 'b', code: 0, wall: 1000, cpu: 136 }, { name: 'c', code: 1, wall: 1000, cpu: 50 },
    { name: 'd', code: 0, wall: 300, cpu: 1 }, { name: 'e', code: 0, wall: 300, cpu: null }, { name: 'f', code: 1, wall: 0, cpu: null, skipped: true },
    { name: 'g', code: 0, wall: 1, cpu: 9 },
    // (the change's own files: a leg of no fixed work has no budget, and fails on its tests alone)
    { name: 'h', code: 0, wall: 0, cpu: 500, free: true }, { name: 'i', code: 1, wall: 0, cpu: 5, free: true },
  ], record, at4)
  is(rows.map(r => r.state), ['PASS', 'OVER', 'FAIL', 'NO BUDGET', 'NO CPU', 'NOT RUN', 'PASS', 'PASS', 'FAIL'], 'a quarter over the record and ten seconds is within the budget')
  is(wall, 3601)
  is(reasons, ['b is over its budget, 136 of 135 CPU s', 'c failed', 'd has no recorded budget (--record)', 'e left no CPU time', 'f did not run', 'i failed'], 'past the quarter of an hour is no reason')
  is(targets, ['a took 1000 s, past twice the 60 s recorded', 'b took 1000 s, past twice the 60 s recorded', 'c took 1000 s, past twice the 60 s recorded',
    'e took 300 s, past twice the 60 s recorded', '60.0 of 15 min; the longest legs: a 16.7, b 16.7, c 16.7 min'], 'a slow wall and the quarter of an hour are targets')
  is(landingVerdict([{ name: 'd', code: 0, wall: 900, cpu: 1 }], record, at4).targets, [], 'a quarter of an hour is within it')
  // a leg is held to the record at its own count of processes, else the nearest count's that
  // holds it, scaled by 2% a process; never to a record of another sample
  const at = (jobs, leg, cpu, sample = '4') => landingVerdict([{ name: leg, code: 0, wall: 60, cpu }], record, { jobs, sample })
  is(at('8', 'a', 635).rows[0].budget, 635, 'the record at 8 for a run at 8')
  is(at('8', 'b', 1).rows[0].budget, 100 * 1.08 * 1.25 + 10, 'a leg the record at 8 lacks: the record at 4, scaled to 8')
  is([at('6', 'b', 140).rows[0].state, at('6', 'b', 141).reasons], ['PASS', ['b is over its budget, 141 of 140 CPU s (the record at 4 processes, scaled to 6)']])
  is(at('6', 'a', 1).rows[0].from, 8, 'two counts as near: the larger')
  is(at('6', 'a', 1).rows[0].recordedWall, null, 'a wall recorded at another count is no target')
  is(at('4', 'a', 1, '1').reasons, ['a has no budget at JZ_TEST_SAMPLE=1: the records at 4, 8 processes are of another'])
  throws(() => landingVerdict([], record, {}), /JZ_TEST_JOBS/)
  // a leg over its budget that ran again beside the base's tree is read there: neither the record nor its own first run
  const based = landingVerdict([{ name: 'b', code: 0, wall: 60, cpu: 300, beside: [136, 120] }, { name: 'a', code: 0, wall: 60, cpu: 136, beside: [200, 100] }], record, at4)
  is(based.rows.map(r => [r.state, r.cpu, r.budget]), [['PASS', 136, 160], ['OVER', 200, 135]], 'the base measured beside it, a quarter over and ten seconds')
  is(based.reasons, ['a is over its budget, 200 of 135 CPU s (the base\'s tree beside it: 100)'])
  // --record writes a run whose every leg passed, at its count, and keeps the other counts
  const passed = [{ name: 'a', code: 0, wall: 61.04, cpu: 99.96, whole: true }]
  is(landingRecord(record, passed, { ...at4, jobs: '6', measured: 'm' }), { landing: { ...record, 6: { measured: 'm', sample: 4, legs: { a: [100, 61] } } }, refused: [] })
  is(landingRecord(record, [...passed, { name: 'h', code: 0, wall: 9, cpu: 9, whole: true, free: true }], { ...at4, jobs: '6', measured: 'm' }).landing[6].legs, { a: [100, 61] }, 'a leg of no fixed work is no budget')
  for (const leg of [{ code: 1, whole: true, cpu: 1 }, { code: 0, whole: false, cpu: 1 }, { code: 0, whole: true, cpu: null }, { code: 1, skipped: true, cpu: null }])
    is(landingRecord(record, [...passed, { name: 'z', wall: 1, ...leg }], { ...at4, measured: 'm' }), { landing: record, refused: ['z'] }, `refused: ${JSON.stringify(leg)}`)
  // the listings run first and a tree they move is not checked; the quick tier at the default level
  // and at level 3 armed; the change's own files under the sweep of levels, with no budget; the
  // base's bench bytes, with none either; the bench bytes read against them. The battery's legs are CI's.
  const tasks = landingTasks({ base: 'b' }), by = Object.fromEntries(tasks.map(t => [t.name, t]))
  is(tasks.map(t => t.name), ['listings', 'lint', 'audit', 'quick', 'quick-invariants', 'touched', 'touched-wasi', 'bench-base', 'bench-bytes'])
  // the base's hashes are a leg no budget holds: the leg a budget holds does the same work on a base it meets first
  is([by['bench-base'].args, by['bench-base'].free, by['bench-bytes'].free], [['scripts/bench-bytes.mjs', '--base=b', '--base-rows'], true, undefined])
  is(tasks.filter(t => t.refuses).map(t => t.name), ['listings'])
  is([by.quick.args, by['quick-invariants'].args], [['test/index.js', '--suite=quick'], ['test/index.js', '--suite=quick']])
  is([by.quick.env.JZ_TEST_OPTIMIZE, by['quick-invariants'].env.JZ_TEST_OPTIMIZE, by['quick-invariants'].env.JZ_DEBUG_INVARIANTS], [undefined, '3', '1'])
  is([by.touched.args, by.touched.env.JZ_TEST_SWEEP, by['bench-bytes'].args], [['test/index.js', '--touched=b'], '1', ['scripts/bench-bytes.mjs', '--base=b']])
  is([by['touched-wasi'].args, by['touched-wasi'].env.JZ_TEST_HOST, by['touched-wasi'].env.JZ_TEST_SWEEP], [['test/index.js', '--touched=b'], 'wasi', undefined])
  is(tasks.filter(t => t.free).map(t => t.name), ['touched', 'touched-wasi', 'bench-base'])
  // the bench bytes read against the base: a moved case, a case that no longer compiles, a new one
  const corpus = o => new Map(Object.entries(o).map(([id, [size, speed]]) => [id, { id, size, speed }]))
  is(compareRows(corpus({ a: ['10:x', '20:y'], b: ['5:p', '6:q'], c: ['7:r', '8:s'] }), corpus({ a: ['10:x', '20:y'], b: ['4:p2', '6:q2'], c: ['7:r', 'ERR boom'], d: ['1:n', '2:m'] })), {
    moved: 2, broken: 1, sum: { size: [22, 21], speed: [26, 26] },
    lines: ['b: size -1, speed +0 (same size, other bytes)', 'c: size +0, speed 8:s -> ERR boom', 'd: a new case, size 1:n, speed 2:m'],
  })
  // the size tier against AssemblyScript's bytes: smaller, or within an exception's band
  is(sizeBands(corpus({ small: ['10:x', '0:y'], even: ['20:x', '0:y'], banded: ['50:x', '0:y'], past: ['51:x', '0:y'], alone: ['9:x', '0:y'], broken: ['ERR boom', '0:y'] }),
    new Map([['small', 11], ['even', 20], ['banded', 10], ['past', 10], ['broken', 5], ['alone', 0]]), new Map([['banded', { band: 5 }], ['past', { band: 5 }]])),
  ["even: 20 B is 1.000 of AssemblyScript's 20", "past: 51 B is 5.100 of AssemblyScript's 10, past the 5 of its exception"],
  'a case no smaller, and one past its band; not one within it, one with no port, one that does not compile')
  // the tiers a case was run at answer one checksum: a run that failed and a tier that answers otherwise are lines
  is(tiersApart(new Map(Object.entries({ same: { answers: { size: '7', 2: '7', speed: '7' } }, failed: { answers: { size: '7', 2: 'ERR exit 1: boom', speed: '7' } },
    other: { answers: { size: '8', 2: '7', speed: '7' } }, unrun: {} }))),
  ['failed: size answers 7, level 2 ERR exit 1: boom, speed 7', 'other: size answers 8, level 2 7, speed 7'], 'a tier whose run failed, a tier that answers otherwise; not a case that was not run')
  // the memory a pass wrote against the base's: a quarter more and a megabyte is a line, at either tier
  const MB = 1 << 20, wrote = o => new Map(Object.entries(o).map(([id, [size, speed]]) => [id, { id, memory: { size, speed } }]))
  is(memoryGrown(wrote({ kept: [4 * MB, 4 * MB], small: [65536, 65536], large: [40 * MB, 40 * MB], less: [9 * MB, 9 * MB], failed: [] }),
    wrote({ kept: [4 * MB, 36 * MB], small: [4 * 65536, 65536], large: [48 * MB, 51 * MB], less: [2 * MB, 9 * MB], failed: [MB, 9 * MB], fresh: [90 * MB, 90 * MB] })),
  ["kept: a pass at speed writes 36.0 MB of memory, the base's 4.0", "large: a pass at speed writes 51.0 MB of memory, the base's 40.0"],
  'not one that grew by less than either bound, one the base did not run, a new one')
  const ran = (rows) => new Map(Object.entries(rows).map(([id, work]) => [id, { work }]))
  is(workGrown(ran({ more: 1000, near: 1000, less: 1000, uncounted: undefined }), ran({ more: 1101, near: 1100, less: 10, uncounted: 5, fresh: 9 })),
    ["more: a pass at speed runs 1101 operators, 1.101 of the base's 1000"], 'nor one a tenth more or less, one not counted in the base, a new one')
  // (a case that is another program here, its package's pin moved, is told and held to nothing)
  const parser = (program, work, size) => new Map([['parser', { work, program, memory: { size, speed: 0 } }]]), pins = [parser('a', 1000, 4 * MB), parser('b', 5000, 9 * MB)]
  is([workGrown(...pins), memoryGrown(...pins), otherPrograms(...pins)], [[], [], ["parser: another program than the base's, 5.000 of its operators"]])
  is([workGrown(pins[0], parser('a', 5000, 9 * MB)).length, memoryGrown(pins[0], parser('a', 5000, 9 * MB)).length, otherPrograms(pins[0], parser('a', 5000, 9 * MB))], [1, 1, []])
  // a count that failed is a line of its own (the first form dropped the case from the bytes beside it, unsaid:
  // 18 of 115 on CI, whose wabt wrote a form of the imports Node does not read)
  is(uncounted(ran({ counted: 5, failed: 'ERR boom', none: undefined })), ['failed: its operators were not counted: boom'], 'not one that was counted, nor one where no tool counts')
  // the record: one a count of processes, each of a sample. (A leg it lacks is the landing
  // check's own red, "has no recorded budget", and --record writes it: held here as well, a
  // new leg would fail the core leg the record has to pass.)
  const { landing } = JSON.parse(readFileSync(join(root, 'test/native-costs.json'), 'utf8'))
  ok(Object.keys(landing).length > 0 && Object.entries(landing).every(([k, r]) => /^\d+$/.test(k) && r.sample > 0 && Object.keys(r.legs).length > 0), 'a record a count of processes')
})

test('landing: a touched file runs on the legs that own it', () => {
  // every registered file differs from the first commit, so a leg's touched files are then the
  // leg's own (a shallow checkout has no first commit to tell them by)
  const git = (...a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' }).stdout.trim()
  if (git('rev-parse', '--is-shallow-repository') !== 'false') return console.log('  a shallow checkout: not asked')
  const first = git('rev-list', '--max-parents=0', 'HEAD').split('\n').pop()
  const touched = env => {
    const r = spawnSync(process.execPath, ['test/index.js', '--list', `--touched=${first}`], { cwd: root, env: clean(env), encoding: 'utf8', timeout: 30000 })
    if (r.error || r.status !== 0) throw Error(r.error?.message || r.stderr)
    return new Set(r.stdout.trim().split('\n').slice(1))
  }
  const plain = touched(), wasi = touched({ JZ_TEST_HOST: 'wasi' }), opt = touched({ JZ_TEST_OPTIMIZE: '0' })
  ok(plain.has('self-compile') && plain.has('cli') && plain.has('fuzz') && plain.has('math'), 'the default leg runs every touched file')
  ok(!wasi.has('self-compile') && !wasi.has('cli') && wasi.has('fuzz') && wasi.has('math'), 'a host leg leaves the bootstrap suite and what no leg changes')
  ok(!opt.has('self-compile') && !opt.has('cli') && !opt.has('fuzz') && opt.has('math'), 'an opt leg leaves those and what names its own levels')
})

test('populations: JZ_TEST_SAMPLE keeps one program in n, the same ones every run, and the name says so', () => {
  const ten = JSON.stringify([...Array(10).keys()])
  const pick = (env) => {
    const source = `import { sample, sampled } from './test/_population.js'
console.log(JSON.stringify([sample(${ten}, 'a'), sample(${ten}, 'a'), sample(${ten}, 'b'), sample([7], 'a'), sample([], 'a'), sampled('t')]))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: root, env: clean(env), encoding: 'utf8', timeout: 60000 })
    return r.status === 0 ? JSON.parse(r.stdout) : r.stderr
  }
  const all = JSON.parse(ten)
  is(pick({ JZ_TEST_SAMPLE: undefined }), [all, all, all, [7], [], 't'])
  const [a, again, b, one, none, name] = pick({ JZ_TEST_SAMPLE: '4' })
  is(a.length, 3, 'the ceiling of one in four')
  is(again, a, 'the same places on every call')
  ok(a.every((x, i) => all.includes(x) && (i === 0 || x > a[i - 1])), `kept in their order: ${a}`)
  ok(a.join() !== b.join(), `another list's label keeps other places: ${a} and ${b}`)
  is([one, none, name], [[7], [], 't (one program in 4, seed 1)'])
  for (const bad of ['0', '2.5', 'x']) ok(String(pick({ JZ_TEST_SAMPLE: bad })).includes(`JZ_TEST_SAMPLE must be a whole number of 1 or more, not '${bad}'`), bad)
})

test('suite processes: the idle cores, contiguous runs of near-equal weight, only where files share nothing', () => {
  const gib = 1024 ** 3
  is(suiteJobs(undefined, 100, 14, 3.4, 36 * gib), 10, 'a core stays free, busy cores stay with their work')
  is(suiteJobs(undefined, 100, 14, 20, 36 * gib), 1, 'a busy machine gets one process')
  const measured = suiteJobs(undefined, 1000)
  ok(Number.isInteger(measured) && measured >= 1 && measured <= 1000, 'the busy cores are measured when not given')
  is(suiteJobs(undefined, 100, 64, 0, 8 * gib), 4, 'a process to every 2 GiB')
  is(suiteJobs(undefined, 3, 64, 0, 64 * gib), 3, 'never more processes than files')
  is(suiteJobs('6', 100, 2, 9, gib), 6, 'an explicit count is honored')
  for (const v of ['', '0', '1.5']) throws(() => suiteJobs(v, 100))
  const weight = { a: 5, b: 1, c: 1, d: 1, e: 4 }, files = Object.keys(weight)
  is(shards(files, f => weight[f], 3), [['a'], ['b', 'c', 'd'], ['e']])
  is(shards(['a', 'b'], f => weight[f], 8), [['a'], ['b']], 'more runs asked than files')
  is(shards([], f => weight[f], 3), [])
  // every file in exactly one run, in order, whatever the count and the weights
  for (const w of [f => weight[f], () => 0, f => f === 'e' ? 99 : 1]) for (let n = 1; n <= 7; n++) {
    const runs = shards(files, w, n)
    is(runs.flat(), files)
    ok(runs.length <= n && runs.every(r => r.length))
  }
  is(['core', 'generated', 'quick', 'integration', 'bootstrap', 'all'].map(splits), [true, true, true, false, false, false])
  // --jobs is refused where a run cannot split; an empty JZ_TEST_JOBS is unset
  const listed = (args, env) => spawnSync(process.execPath, ['test/index.js', '--list', ...args], { cwd: root, env: clean(env), encoding: 'utf8', timeout: 30000 })
  is(listed(['--jobs=2']).status, 0)
  is(listed(['--jobs=2'], { JZ_TEST_JOBS: '' }).stdout, listed([]).stdout)
  for (const args of [['--jobs=2', 'math'], ['--jobs=2', '--suite=integration'], ['--jobs=2', '--suite=all']]) ok(listed(args).status !== 0, args.join(' '))
})

// The recorded costs of the suites a run splits (test/native-costs.json), by leg.
const splitRows = () => {
  const { runs } = JSON.parse(readFileSync(join(root, 'test/native-costs.json'), 'utf8'))
  const rows = Object.entries(runs).filter(([run]) => splits(run.split('-')[0]))
  if (!rows.some(([run]) => run === 'core-default')) throw Error('test/native-costs.json: the default core leg is not timed')
  return rows
}

test('suite processes: weighed by the leg\'s CPU seconds, an untimed file by its bytes; none far over the mean', () => {
  const bytes = { a: 100, b: 300, x: 200 }
  is(['a', 'b', 'x'].map(estimated(['a', 'b', 'x'], { a: 2, b: 6 }, f => bytes[f])), [2, 6, 4], 'an untimed file weighs its bytes at the seconds a byte of the timed: 8 s for 400 bytes')
  is(estimated(['x'], { a: 2 }, f => bytes[f])('x'), 200, 'none of the list timed: the bytes alone')
  is(estimated(['a', 'x'], { a: 0 }, f => bytes[f])('a'), 0, 'a file timed at nothing is timed')
  const weight = { a: 5, b: 1, c: 1, d: 1, e: 4 }
  is(plan(Object.keys(weight), f => weight[f], 1), [{ files: ['a'], weight: 5 }, { files: ['e'], weight: 4 }, { files: ['b', 'c', 'd'], weight: 3 }], 'three runs to a process, the dearest first')
  // On each split suite's recorded costs, at 4 and at 12 processes and at every seed, each
  // next run to the first process free as runTasks gives them: the dearest process within
  // 1.3 of the mean, or no dearer than the dearest file where that file alone is more (no
  // plan splits a file).
  for (const [run, { files }] of splitRows()) {
    const names = Object.keys(files), cost = f => files[f][0], total = names.reduce((sum, f) => sum + cost(f), 0)
    const file = Math.max(...names.map(cost))
    for (const jobs of [4, 12]) {
      let dearest = 0, worst = 0
      for (let seed = 0; seed < names.length; seed++) {
        const loads = Array(jobs).fill(0)
        for (const r of plan(names, cost, jobs, seed)) loads[loads.indexOf(Math.min(...loads))] += r.weight
        if (Math.max(...loads) > dearest) [dearest, worst] = [Math.max(...loads), seed]
      }
      ok(dearest <= Math.max(1.3 * total / jobs, file), `${run}, ${jobs} processes: the dearest is ${(dearest * jobs / total).toFixed(2)} of the mean at seed ${worst}${dearest === file ? ', one file' : ''}`)
    }
  }
})

test('suite costs: a slice prints its files\' times, and runs cut elsewhere tell a dear file from a slow machine', () => {
  const cost = { a: 30, b: 20, c: 10, d: 10, e: 10, f: 10, g: 40, h: 10 }, before = { a: 10, b: 10, c: 10, d: 10, e: 10, f: 10, g: 40 }
  const ran = (speed, files) => Object.fromEntries([...files].map(f => [f, cost[f] * speed]))
  const told = costsOf([ran(1, 'abcd'), ran(2, 'efgh'), ran(1.5, 'cdef'), ran(1, 'ghab')], before)
  is(Object.keys(cost).map(f => Math.round(told[f] / told.c * 100) / 10), Object.values(cost), 'a and b dearer than the table has them, h new to it, on four machines of three speeds')
  is(Object.values(costsOf([ran(2, 'cde')], before)).map(Math.round), [10, 10, 10], 'one run alone: on the table\'s scale')
  // files about half a second, each over it on one machine and under it on the other
  const slight = i => Object.fromEntries([...'pqrstuvw'].map((f, k) => [f, k % 2 === i ? 0.6 : 0.4])), all = { ...before, h: 10 }
  is(Object.entries(costsOf([{ ...ran(1, 'cdef'), ...slight(0) }, { ...ran(1, 'cdef'), ...slight(1) }], all)).map(([, s]) => Math.round(s * 10) / 10),
    [10, 10, 10, 10, ...Array(8).fill(0.5)], 'files about half a second move no scale')
  // the slice of the least file: its times printed under the row they are of, beside how many files that has
  const names = list('core'), { files } = splitRows().find(([run]) => run === 'core-default')[1]
  const weight = estimated(names, Object.fromEntries(Object.entries(files).map(([f, [s]]) => [f, s])), f => statSync(join(root, 'test', `${f}.js`)).size)
  const cut = arcs(names, weight, names.length, 0), i = cut.reduce((min, _, k) => cut[k].reduce((s, f) => s + weight(f), 0) < cut[min].reduce((s, f) => s + weight(f), 0) ? k : min, 0)
  const r = spawnSync(process.execPath, ['test/index.js', `--slice=${i + 1}/${names.length}`, '--costs'], { cwd: root, env: clean({ JZ_TEST_SEED: '0', JZ_TEST_SAMPLE: undefined }), encoding: 'utf8', timeout: 120000 })
  const [, row, of, times] = r.stdout.match(/^# costs (\S+) (\d+) (\{.*\})$/m) ?? []
  is([r.status, row, +of, Object.keys(JSON.parse(times ?? '{}'))], [0, 'core-default', names.length, cut[i]], r.stderr)
  ok(Object.values(JSON.parse(times)).every(t => t.length === 4 && t.every(n => n >= 0)), 'CPU seconds, tests, assertions, wall seconds')
})

test('suite processes: a seed moves every boundary, so each file starts a process and each pair of neighbours meets in one', () => {
  const weight = { a: 5, b: 1, c: 1, d: 1, e: 4 }, files = Object.keys(weight), w = f => weight[f]
  is(plan(files, w, 1, 0), plan(files, w, 1), 'seed 0 cuts the list as it stands')
  is(plan(files, w, 1, 5), plan(files, w, 1), 'the seed counts files round the ring')
  is(plan(['a', 'b', 'c', 'd', 'e', 'f'], () => 1, 1, 1).map(r => r.files), [['b', 'c'], ['d', 'e'], ['f', 'a']], 'seed 1 starts the ring at the second file')
  is(shards(['a', 'b', 'e'], w, 3), [['a'], ['b'], ['e']], 'a file of a run\'s weight or more runs alone')
  // On each split suite's recorded costs at 3 processes (CI's runner) and 4: every plan is
  // arcs of the ring holding each file once; over the seeds each file starts a run, and two
  // neighbours share one unless one of them weighs a run or more and runs alone.
  for (const [run, { files }] of splitRows()) {
    const names = Object.keys(files), cost = f => files[f][0], total = names.reduce((sum, f) => sum + cost(f), 0)
    const at = new Map(names.map((f, i) => [f, i]))
    for (const jobs of [3, 4]) {
      const starts = new Set(), met = new Set(), broken = []
      for (let seed = 0; seed < names.length; seed++) {
        const runs = plan(names, cost, jobs, seed)
        if (runs.flatMap(r => r.files).toSorted().join() !== names.toSorted().join()) broken.push(seed)
        for (const { files: r } of runs) {
          starts.add(r[0])
          for (let i = 1; i < r.length; i++) {
            if ((at.get(r[i - 1]) + 1) % names.length !== at.get(r[i])) broken.push(seed)
            met.add(r[i])
          }
        }
      }
      const alone = f => cost(f) * jobs * 3 >= total
      const apart = names.slice(1).filter((f, i) => !met.has(f) && !alone(f) && !alone(names[i]))
      is(broken, [], `${run}, ${jobs} processes: every plan is arcs of the ring, each file once`)
      is(names.filter(f => !starts.has(f)), [], `${run}, ${jobs} processes: every file starts a run at some seed`)
      is(apart, [], `${run}, ${jobs} processes: every file meets the one before it at some seed`)
    }
  }
})

test('suite slices: arcs of the ring over machines, none far over its share, and the slices CI runs together the whole leg', () => {
  const weight = { a: 5, b: 1, c: 1, d: 1, e: 4 }, files = Object.keys(weight), w = f => weight[f]
  is(arcs(files, w, 2), [['a', 'b'], ['c', 'd', 'e']])
  is(arcs(files, w, 2, 2), [['c', 'd', 'e'], ['a', 'b']], 'the seed turns the ring')
  // On each split suite's recorded costs, for 2 to 4 machines and every seed: arcs of the ring
  // holding each file once, none heavier than its share and the dearest file.
  for (const [run, { files }] of splitRows()) {
    const names = Object.keys(files), cost = f => files[f][0], total = names.reduce((sum, f) => sum + cost(f), 0)
    const dearest = Math.max(...names.map(cost))
    for (const n of [2, 3, 4]) {
      const bad = []
      for (let seed = 0; seed < names.length; seed++) {
        const parts = arcs(names, cost, n, seed), flat = parts.flat()
        if (parts.length > n || flat.length !== names.length || flat.some((f, i) => f !== names[(seed + i) % names.length])
          || parts.some(p => p.reduce((sum, f) => sum + cost(f), 0) > total / n + dearest)) bad.push(seed)
      }
      is(bad, [], `${run}, ${n} machines`)
    }
  }
  // CI's matrix, through test/index.js itself: each leg's slices 1 to n, each the arc the leg's
  // row (or, without one, its armed twin's or the default leg's) cuts, together every file once.
  const workflow = readFileSync(join(root, '.github/workflows/test.yml'), 'utf8')
  const job = name => workflow.split(/\n {2}(?=[\w-]+:\n)/).find(s => s.startsWith(`${name}:\n`)) ?? ''
  // a variant's environment as its job's shell sets it: `opt0) export K=V ...;;` or `= wasi ]; then export K=V; fi`
  const envOf = text => {
    const out = {}
    for (const m of text.matchAll(/^\s*(\w+)\) export ([^;]+);;$|= (\w+) \]; then export ([^;]+); fi/gm))
      out[m[1] ?? m[3]] = Object.fromEntries((m[2] ?? m[4]).trim().split(/\s+/).map(kv => kv.split('=')))
    return variant => out[variant] ?? {}
  }
  for (const name of ['test', 'integration']) is(envOf(job(name))('opt3'), { JZ_TEST_OPTIMIZE: '3', JZ_DEBUG_INVARIANTS: '1' }, `${name} runs level 3 armed`)
  // the generated files that divide their levels run at the levels the default leg leaves
  const levelsJob = job('generated-levels'), levelsEnv = envOf(levelsJob)
  ok(/variant: \[opt0, opt3\]/.test(levelsJob) && levelsJob.includes('npm run test:generated -- --leg-levels'), 'generated-levels: at level 0 and 3, the files that divide their levels')
  is([levelsEnv('opt0'), levelsEnv('opt3')], [{ JZ_TEST_OPTIMIZE: '0' }, { JZ_TEST_OPTIMIZE: '3' }])
  const divided = list('generated', { JZ_TEST_OPTIMIZE: '0' }).filter(f => dividesLevels(readFileSync(join(root, 'test', `${f}.js`), 'utf8')))
  ok(divided.length > 0, 'some generated file divides its levels')
  is(spawnSync(process.execPath, ['test/index.js', '--list', '--suite=generated', '--leg-levels'], { cwd: root, env: clean({ JZ_TEST_OPTIMIZE: '0' }), encoding: 'utf8', timeout: 30000 }).stdout.trim().split('\n'), divided, '--leg-levels selects them')
  const { runs } = JSON.parse(readFileSync(join(root, 'test/native-costs.json'), 'utf8'))
  const head = parseInt(spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.slice(0, 8), 16)
  for (const [name, suite, variants] of [['test', 'core', ['default', 'opt0', 'opt3', 'wasi']], ['generated', 'generated', ['default', 'wasi']]]) {
    const text = job(name), legs = {}, env = envOf(text)
    ok(text.includes('-- --slice=${{ matrix.slice }}/${{ matrix.slices }} --costs\n'), `${name}: each job runs its slice, and prints what its files took`)
    for (const [, variant, i, n] of text.matchAll(/- \{ variant: (\w+), slice: (\d+), slices: (\d+) \}/g)) (legs[variant] ??= []).push([+i, +n])
    is(Object.keys(legs), variants, `${name}: every leg`)
    for (const [variant, parts] of Object.entries(legs)) for (const s of [7, head]) {
      const n = parts[0][1], seed = { JZ_TEST_SEED: String(s), JZ_TEST_SAMPLE: undefined }
      is(parts, Array.from({ length: n }, (_, i) => [i + 1, n]), `${name} (${variant}): slices 1 to ${n}`)
      const whole = list(suite, { ...env(variant), ...seed })
      const row = [env(variant), { ...env(variant), JZ_DEBUG_INVARIANTS: '1' }, {}].map(e => runs[`${suite}-${legOf(e)}`]).find(Boolean).files
      const want = arcs(whole, estimated(whole, Object.fromEntries(Object.entries(row).map(([f, [sec]]) => [f, sec])), f => statSync(join(root, 'test', `${f}.js`)).size), n, s)
      const got = parts.map(([i]) => spawnSync(process.execPath, ['test/index.js', '--list', `--suite=${suite}`, `--slice=${i}/${n}`], { cwd: root, env: clean({ ...env(variant), ...seed }), encoding: 'utf8', timeout: 30000 }).stdout.trim().split('\n'))
      is(got, want, `${name} (${variant}), seed ${s}: the arcs the row cuts`)
      is(got.flat().toSorted(), whole.toSorted(), `${name} (${variant}), seed ${s}: together every file of the leg once`)
    }
  }
  // a slice of named files, or of a suite that does not split, is refused
  for (const args of [['--slice=1/2', 'math'], ['--slice=1/2', '--suite=integration']])
    ok(spawnSync(process.execPath, ['test/index.js', '--list', ...args], { cwd: root, env: clean(), encoding: 'utf8', timeout: 30000 }).status !== 0, args.join(' '))
})

test('suite processes: a split run cuts its runs where the seed and the leg\'s costs say', () => {
  // A split generated or quick run whose grep matches no test: each run imports its files
  // and runs none of their tests (about 3 CPU seconds a run of the suite).
  const split = (seed, suite = 'generated') => spawnSync(process.execPath, ['test/index.js', `--suite=${suite}`, '--jobs=2'], {
    cwd: root, env: clean({ TST_GREP: '^no test has this name$', JZ_TEST_SEED: seed, JZ_TEST_SAMPLE: undefined }), encoding: 'utf8', timeout: 120000,
  })
  const ran = r => [...r.stdout.matchAll(/^PASS (\S+) /gm)].map(m => m[1]).toSorted()
  const planned = (seed, suite = 'generated', row = 'generated-default') => {
    const selected = list(suite)
    const timed = Object.fromEntries(Object.entries(JSON.parse(readFileSync(join(root, 'test/native-costs.json'), 'utf8')).runs[row].files).map(([f, [s]]) => [f, s]))
    const weight = estimated(selected, timed, f => statSync(join(root, 'test', `${f}.js`)).size)
    return plan(selected, weight, 2, seed).map(r => `${suite}-${r.files[0]}`).toSorted()
  }
  const quick = split('7', 'quick')
  is(quick.status, 0, quick.stderr)
  is(ran(quick), planned(7, 'quick', 'core-default'), 'the quick tier\'s runs, cut by the core row its files have')
  // A quick process past five minutes fails as a hang (test/index.js). The same split with
  // the bound made a tenth of a second as this run loads: every process outlives it.
  const bounded = spawnSync(process.execPath, ['--import', './test/_mutant.mjs', 'test/index.js', '--suite=quick', '--jobs=2'], {
    cwd: root, env: clean({ TST_GREP: '^no test has this name$', JZ_TEST_SEED: '7', JZ_TEST_SAMPLE: undefined, JZ_TEST_TIMEOUT: undefined, JZ_MUTANT_EDITS: JSON.stringify({ 'test/index.js': [['? 300_000 :', '? 100 :']] }) }),
    encoding: 'utf8', timeout: 120000,
  })
  ok(bounded.status !== 0 && /^FAIL quick-\S+ [\d.]+s \(timeout\)$/m.test(bounded.stdout), `a quick run's process has a bound: ${bounded.stdout.slice(-300)}${bounded.stderr.slice(-300)}`)
  for (const seed of [7, 30]) {
    const r = split(String(seed))
    is(r.status, 0, r.stderr)
    ok(r.stdout.includes(`# seed ${seed}: JZ_TEST_SEED=${seed} repeats these runs`), 'the header names the seed')
    is(ran(r), planned(seed), `seed ${seed}: the runs the plan cuts by the generated-default row`)
  }
  ok(planned(7).join() !== planned(30).join(), 'two seeds cut different runs')
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout
  ok(split(undefined).stdout.includes(`# seed ${parseInt(head.slice(0, 8), 16)}:`), 'unset, the seed is the commit checked out')
  const bad = split('x')
  ok(bad.status !== 0 && bad.stderr.includes('JZ_TEST_SEED'), 'a seed that is no whole number is refused')
})

test('test reporter: BigInt failures preserve later failures and the final result', () => {
  const fixture = `import test from ${JSON.stringify(import.meta.resolve('tst'))};
    import { is } from ${JSON.stringify(import.meta.resolve('tst/assert.js'))};
    test('scalar BigInt', () => is(7n, 8n));
    test('nested BigInt array', () => is([1, [2n]], [1, [3n]]));
    test('after failures', () => is(1, 1));`
  const source = `import { runFiles } from './test/_run.js';
    const r = await runFiles([${JSON.stringify('data:text/javascript,' + encodeURIComponent(fixture))}]);
    console.log('failures=' + r.failed.length); process.exitCode = r.failed.length ? 1 : 0;`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: root, env: clean({ TST_FORMAT: 'tap', TST_GREP: undefined, TST_BAIL: undefined }), encoding: 'utf8', timeout: 30000,
  })
  is(r.status, 1)
  ok(r.stdout.includes('"7n"') && r.stdout.includes('"3n"'), 'both assertion values print')
  ok(r.stdout.includes('ok 3 - after failures'), 'reporting continues after each failure')
  ok(r.stdout.includes('failures=2'), 'the runner returns all failures')
  is(r.stderr, '')
})

test('test collection: batched checkpoints and forced final cleanup', () => {
  let calls = 0
  const collect = collector(() => calls++)
  for (let i = 0; i < 31; i++) collect()
  is(calls, 0)
  collect(); is(calls, 1)
  collect(true); is(calls, 2)
})

test('shared test kernel: one fresh fallback, validated explicit bytes, sticky failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-shared-test-'))
  const bytes = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]), path = join(dir, 'kernel.wasm')
  let builds = 0
  const fresh = () => { builds++; return bytes }
  try {
    const own = sharedKernel(fresh, {})
    is(own(), bytes); is(own(), bytes); is(builds, 1)
    writeFileSync(path, bytes)
    const env = { JZ_SELF_TEST_KERNEL: path, JZ_SELF_TEST_KERNEL_SHA256: kernelHash(bytes) }
    const shared = sharedKernel(fresh, env)
    is(Object.keys(new WebAssembly.Instance(new WebAssembly.Module(shared())).exports), [], 'minimal valid module has no exports')
    ok(shared() === shared(), 'A → A reads the artifact once')
    // A second valid artifact exports value() = 22; a loader owns its first
    // artifact, not later writes to the same path or another loader's result.
    const other = Buffer.from([0,97,115,109,1,0,0,0,1,5,1,96,0,1,127,3,2,1,0,7,9,1,5,118,97,108,117,101,0,0,10,6,1,4,0,65,22,11])
    writeFileSync(path, other)
    const second = sharedKernel(fresh, { ...env, JZ_SELF_TEST_KERNEL_SHA256: kernelHash(other) })
    is(new WebAssembly.Instance(new WebAssembly.Module(second())).exports.value(), 22)
    is(shared(), bytes, 'A → B → A: existing loader keeps A, new loader executes B')
    for (const invalid of [Buffer.alloc(0), bytes.subarray(0, -1), other.subarray(0, -1)]) {
      writeFileSync(path, invalid)
      throws(sharedKernel(fresh, { ...env, JZ_SELF_TEST_KERNEL_SHA256: kernelHash(invalid) }), WebAssembly.CompileError)
    }
    writeFileSync(path, bytes)
    is(builds, 1, 'sharing does not rebuild')
    for (const partial of [{ JZ_SELF_TEST_KERNEL: path }, { JZ_SELF_TEST_KERNEL_SHA256: kernelHash(bytes) }])
      throws(sharedKernel(fresh, partial), /both/)
    const bad = sharedKernel(fresh, { ...env, JZ_SELF_TEST_KERNEL_SHA256: 'wrong' })
    throws(bad, /SHA256/); throws(bad, /SHA256/)
    rmSync(path)
    const missing = sharedKernel(fresh, env)
    throws(missing)
    writeFileSync(path, bytes)
    throws(missing, /ENOENT/, 'a repaired file cannot erase this invocation\'s failed build/read')
    writeFileSync(path, 'not wasm')
    throws(sharedKernel(fresh, { ...env, JZ_SELF_TEST_KERNEL_SHA256: kernelHash(Buffer.from('not wasm')) }))
    is(builds, 1, 'invalid shared bytes never fall back to an old dist or another build')
    const failure = new Error('fresh build failed')
    let attempts = 0
    const failed = sharedKernel(() => { attempts++; throw failure }, {})
    for (let i = 0; i < 2; i++) {
      let caught
      try { failed() } catch (e) { caught = e }
      ok(caught === failure, 'a fresh-build failure remains the same error')
    }
    is(attempts, 1, 'failed fresh builds are not retried')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// test/bootstrap.mjs with the expensive build and task execution stubbed, not its
// orchestration, its listing of the hosted suite or legEnv: each run returns its
// exit status, its builds and every runTasks call it made. This is transaction
// evidence, not self-compiler codegen evidence.
function bootstrapFixture(dir) {
  const preload = join(dir, 'preload.mjs'), tasksUrl = new URL('../scripts/test-tasks.mjs', import.meta.url).href
  writeFileSync(preload, `
    import { registerHooks } from 'node:module'
    registerHooks({ load(url, context, next) {
      if (url === ${JSON.stringify(new URL('../scripts/private-build.mjs', import.meta.url).href)}) return {
        format: 'module', shortCircuit: true,
        source: "import fs from 'node:fs'; export function privateBuild() { fs.appendFileSync(process.env.RECORD + '.builds', 'build'); return {bytes: Buffer.from([0,97,115,109,1,0,0,0]), ms: 0} }"
      }
      if (url === ${JSON.stringify(tasksUrl)}) return {
        format: 'module', shortCircuit: true,
        source: ${JSON.stringify(`
          export { legEnv, suiteJobs, positiveInteger } from '${tasksUrl}?actual'
          import fs from 'node:fs'
          export async function runTasks(tasks, options) {
            const path = tasks[0].env.JZ_SELF_TEST_KERNEL ?? tasks[0].env.JZ_KERNEL ?? tasks[0].args[tasks[0].args.indexOf('--kernel') + 1]
            new WebAssembly.Module(fs.readFileSync(path))
            fs.appendFileSync(process.env.RECORD, JSON.stringify({tasks, options, path}) + '\\n')
            if (process.env.OUTCOME === 'throw') throw new Error('task fixture failed')
            return tasks.map(() => ({code: process.env.OUTCOME === 'fail' ? 7 : 0}))
          }
        `)}
      }
      return next(url, context)
    } })
  `)
  // (`handed`: a kernel a job before built, JZ_BOOTSTRAP_KERNEL; none unless a case hands one)
  return (name, args, outcome = 'pass', handed = undefined) => {
    const record = join(dir, name + '.jsonl')
    const r = spawnSync(process.execPath, ['--import', preload, 'test/bootstrap.mjs', ...args], {
      cwd: root, encoding: 'utf8', timeout: 30000, env: clean({ RECORD: record, OUTCOME: outcome, JZ_BOOTSTRAP_KERNEL: handed,
        JZ_KERNEL: 'stale-kernel', JZ_SELF_TEST_KERNEL: 'stale-shared', JZ_SELF_TEST_KERNEL_SHA256: 'stale-hash' }),
    })
    const read = path => existsSync(path) ? readFileSync(path, 'utf8') : ''
    return { status: r.status, stderr: r.stderr, builds: read(record + '.builds'), calls: read(record).split('\n').filter(Boolean).map(l => JSON.parse(l)) }
  }
}

test('bootstrap: one private artifact, isolated child environments, cleanup on success and failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-bootstrap-test-'))
  try {
    const run = bootstrapFixture(dir)
    for (const [name, args, outcome] of [
      ['normal', [], 'pass'], ['recursive', ['--recursive'], 'pass'], ['alone', ['--recursive-only'], 'pass'], ['full', ['--full'], 'pass'], ['slice', ['--hosted=2/3'], 'pass'],
      ['fail', ['--full'], 'fail'], ['throw', ['--full'], 'throw'],
      ['invalid', ['--unknown'], 'fail'], ['slice-zero', ['--hosted=0/3'], 'fail'], ['slice-past', ['--hosted=4/3'], 'fail'],
      ['slice-form', ['--hosted=1'], 'fail'], ['two-modes', ['--hosted=1/3', '--full'], 'fail'],
    ]) {
      const { status, stderr, builds, calls } = run(name, args, outcome)
      is(status, outcome === 'pass' ? 0 : 1, stderr)
      if (outcome === 'fail' && name !== 'fail') { is(builds, '', `${name}: invalid arguments do not build`); continue }
      is(builds, 'build', 'exactly one fresh normal build')
      // the parts first, one at a time; then the hosted files, unless the parts threw
      is(calls.length, { normal: 1, recursive: 1, alone: 1, full: 2, slice: 1, fail: 2, throw: 1 }[name], `${name}: runTasks calls`)
      const [parts, hosted] = name === 'slice' ? [null, calls[0]] : calls
      if (parts) {
        is(parts.options.jobs, 1)
        // (the recursive check alone: CI's job of it, on a kernel of its own)
        is(parts.tasks.map(t => t.name), name === 'alone' ? ['recursive'] : ['self-roundtrip', 'kernel-parity', 'checkpoint', ...(args.length ? ['recursive'] : [])])
        for (const { env } of parts.tasks.filter(t => t.name !== 'recursive')) {
          is(env.JZ_SELF_TEST_KERNEL, parts.path)
          is(env.JZ_SELF_TEST_KERNEL_SHA256, kernelHash(Buffer.from([0,97,115,109,1,0,0,0])))
          is(env.JZ_KERNEL, undefined, 'stale external kernel cannot override the fresh artifact')
        }
      }
      for (const { name: task, env } of [...(parts?.tasks.filter(t => t.name === 'recursive') ?? []), ...(hosted?.tasks ?? [])]) {
        is(env.JZ_SELF_TEST_KERNEL, undefined, 'hosted build-failure fixtures must not inherit the shared-build override')
        is(env.JZ_SELF_TEST_KERNEL_SHA256, undefined)
        is(env.JZ_KERNEL, task.startsWith('hosted-') ? calls[0].path : undefined)
        if (task.startsWith('hosted-')) is(env.JZ_TEST_TARGET, 'jz.wasm')
      }
      if (hosted) ok(hosted.tasks.length && hosted.tasks.every(t => t.name.startsWith('hosted-')), 'a file of the hosted suite to a task')
      for (const { path } of calls) is(existsSync(dirname(path)), false, 'private directory removed after success, nonzero exit or task exception')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// One build for a run's jobs: `--build=<dir>` writes the kernel with what it was built from, and
// JZ_BOOTSTRAP_KERNEL hands it to a later job, which takes it only from the same state of the tree
// and only as the bytes written.
test('bootstrap: a kernel built once is taken by the jobs after it, from this tree alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-bootstrap-handed-'))
  try {
    const run = bootstrapFixture(dir), out = join(dir, 'kernel'), path = join(out, 'jz.wasm'), stub = Buffer.from([0,97,115,109,1,0,0,0])
    const made = run('build', [`--build=${out}`])
    is(made.status, 0, made.stderr)
    is(made.builds, 'build', 'one build')
    is(made.calls.length, 0, 'and nothing run')
    is([...readFileSync(path)], [...stub], 'the kernel as built')
    const stamp = JSON.parse(readFileSync(path + '.json', 'utf8'))
    is(stamp.sha256, kernelHash(stub), 'its bytes\' hash beside it')
    ok(/^[0-9a-f]{64}$/.test(stamp.tree), 'and the state of the tree it was built from')
    for (const [name, args, tasks] of [['handed', [], 3], ['handed-recursive', ['--recursive-only'], 1], ['handed-slice', ['--hosted=1/3'], null]]) {
      const { status, stderr, builds, calls } = run(name, args, 'pass', path)
      is(status, 0, stderr)
      is(builds, '', `${name}: no build of its own`)
      is(calls.length, 1)
      if (tasks) is(calls[0].tasks.length, tasks)
      // (the job's own copy, in its private directory: the handed file is read once)
      ok(calls[0].path !== path, `${name}: runs from a copy of its own`)
      for (const { env } of calls[0].tasks) is(env.JZ_BOOTSTRAP_KERNEL, undefined, 'no task inherits the handed kernel')
    }
    const refused = (name, why) => {
      const { status, stderr, builds, calls } = run(name, [], 'pass', path)
      is(status, 1, `${name}: refused`)
      ok(stderr.includes(why), `${name}: ${stderr.split('\n').find(l => l.includes('bootstrap:')) ?? stderr.slice(0, 200)}`)
      is([builds, calls.length], ['', 0], `${name}: nothing built in its place, nothing run`)
    }
    writeFileSync(path + '.json', JSON.stringify({ ...stamp, tree: 'f'.repeat(64) }))
    refused('another-tree', 'built from another state of the tree')
    writeFileSync(path + '.json', JSON.stringify(stamp))
    writeFileSync(path, Buffer.from([0,97,115,109,1,0,0,0,0]))
    refused('other-bytes', 'not the bytes its build wrote')
    const both = run('build-handed', [`--build=${join(dir, 'again')}`], 'pass', path)
    is([both.status, both.builds], [1, ''], 'a build takes no kernel')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('hosted suite: the slices CI runs are disjoint and together run what the one-process run runs', () => {
  const one = list('all', { JZ_TEST_TARGET: 'jz.wasm' })
  // The packing: every file in exactly one slice, at every count.
  const weight = { a: 5, b: 1, c: 1, d: 1, e: 4 }, files = Object.keys(weight)
  is(slices(files, f => weight[f], 2), [{ files: ['a', 'c'], weight: 6 }, { files: ['b', 'd', 'e'], weight: 6 }])
  is(slices(['a'], f => weight[f], 3).map(s => s.files), [['a'], [], []], 'more slices asked than files')
  is(measured(['a', 'x'], { a: 5, b: 9 })('x'), 5, 'an untimed file weighs as the dearest timed file of the list')
  is(measured(['x'], {})('x'), 1)
  const cost = measured(one, JSON.parse(readFileSync(join(root, 'test/hosted-costs.json'), 'utf8')).seconds)
  for (let n = 1; n <= 12; n++) {
    const parts = slices(one, cost, n)
    is(parts.length, n)
    is(parts.flatMap(s => s.files).toSorted(), one.toSorted(), `${n} slices: every file once`)
  }
  // CI's matrix, through test/bootstrap.mjs itself: slice i of n for every i the
  // workflow names, against the hosted files of --full and of the one-process listing.
  const workflow = readFileSync(join(root, '.github/workflows/self-compile.yml'), 'utf8')
  const matrix = JSON.parse(workflow.match(/^\s+slice: (\[[\d, ]+\])$/m)?.[1] ?? '[]'), n = matrix.length
  ok(n > 1, 'the workflow names its slices')
  is(matrix, Array.from({ length: n }, (_, i) => i + 1), 'the matrix names slices 1 to n')
  ok(workflow.includes('npm run test:bootstrap -- --hosted=${{ matrix.slice }}/${{ strategy.job-total }}'), 'each job runs its slice of as many as the matrix has')
  ok(/run: npm run test:bootstrap\n/.test(workflow), 'a job of its own runs the round-trip, parity and checkpoint checks')
  ok(workflow.includes('npm run test:bootstrap -- --recursive-only\n'), 'and one the recursive check')
  // one build a run: a job makes the kernel, and each job that runs on one waits for it and is handed it
  const n3 = (text) => workflow.split(text).length - 1
  is([n3('run: npm run test:bootstrap -- --build=kernel\n'), n3('run: npm run test:bootstrap')], [1, 4], 'one job builds, three run')
  is([n3('    needs: kernel\n'), n3('      JZ_BOOTSTRAP_KERNEL: kernel/jz.wasm\n'), n3('actions/download-artifact@v4')], [3, 3, 3], 'each of the three waits for the kernel, is handed it and fetches it')
  const dir = mkdtempSync(join(tmpdir(), 'jz-hosted-slices-test-'))
  try {
    const run = bootstrapFixture(dir), owner = new Map()
    const ran = call => call.tasks.map(t => { is(t.args.slice(0, -1), ['--stack-size=1968', 'test/index.js']); return t.args.at(-1) })
    for (const i of matrix) {
      const { status, stderr, calls } = run(`slice-${i}`, [`--hosted=${i}/${n}`])
      is(status, 0, stderr)
      is(calls.length, 1, 'a slice job runs its hosted files alone')
      for (const f of ran(calls[0])) {
        ok(!owner.has(f), `${f} runs in slices ${owner.get(f)} and ${i}`)
        owner.set(f, i)
      }
    }
    is([...owner.keys()].toSorted(), one.toSorted(), 'the slices together run every file of the one-process run')
    const full = run('full', ['--full'])
    is(ran(full.calls[1]).toSorted(), one.toSorted(), '--full runs every file of the one-process run')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('compile counts: filtered populations do no work; argument tables reuse their fixture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-count-test-'))
  try {
    for (const [file, grep, calls, assertions] of [
      ['perf-ratchet', '^nothing selected$', 0, 0], ['perf-ratchet', '^perf-ratchet: int ', 40, 1],
      ['pow', '^nothing selected$', 0, 0], ['pow', '^Math.pow runtime', 1, null],
      ['dyn-keys', 'an index key reads a string', 5, 72],
    ]) {
      const path = join(dir, 'calls.json')
      const r = spawnSync(process.execPath, ['--import', './test/_hashes.mjs', 'test/index.js', file], {
        cwd: root, encoding: 'utf8', timeout: 60000,
        env: clean({ JZ_HASHES: path, TST_GREP: grep, TST_FORMAT: 'tap' }),
      })
      is(r.status, 0, r.stderr || r.stdout)
      is(JSON.parse(readFileSync(path, 'utf8')).meta.calls, calls, `${file}, ${grep}: actual compile calls`)
      if (assertions != null) ok(r.stdout.includes(`# assertions ${assertions}\n`), 'semantic assertions still execute')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('compile recorder: the active entry records duplicate calls and effective matrix options', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-hash-test-'))
  try {
    const records = []
    for (const optimize of [undefined, '0']) {
      const path = join(dir, `${optimize ?? 'default'}.json`)
      const r = spawnSync(process.execPath, ['--import', './test/_hashes.mjs', '--input-type=module', '-e', `
        import { compile } from './index.js'
        for (let i = 0; i < 2; i++) compile('export const f = () => 42')
      `], { cwd: root, env: clean({ JZ_HASHES: path, JZ_TEST_OPTIMIZE: optimize }), encoding: 'utf8', timeout: 60000 })
      is(r.status, 0, r.stderr)
      const record = JSON.parse(readFileSync(path, 'utf8'))
      is(record.meta.calls, 2); is(record.meta.keys, 1)
      is(Object.values(record.measurements)[0].calls, 2)
      ok(Object.values(record.measurements)[0].ms > 0)
      records.push(record)
    }
    ok(Object.keys(records[0].entries)[0] !== Object.keys(records[1].entries)[0], 'O0 and default are not incorrectly counted as duplicate work')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('test tasks: bounded concurrency, logs, and nonzero/spawn/timeout failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz-task-test-')), events = join(dir, 'events')
  try {
    const tasks = Array.from({ length: 4 }, (_, i) => ({ name: `job-${i}`, args: ['-e', `
      const fs = require('fs'), path = ${JSON.stringify(events)}
      fs.appendFileSync(path, '+${i}\\n')
      console.log('job ${i}')
      setTimeout(() => fs.appendFileSync(path, '-${i}\\n'), 100)
    `] }))
    const results = await runTasks(tasks, { jobs: 2, logDir: dir, timeout: 10000 })
    is(results.map(r => r.code), [0, 0, 0, 0])
    let active = 0, peak = 0
    for (const line of readFileSync(events, 'utf8').trim().split('\n')) {
      active += line[0] === '+' ? 1 : -1
      peak = Math.max(peak, active)
      ok(active >= 0 && active <= 2)
    }
    is(active, 0); is(peak, 2)
    ok(readFileSync(results[0].log, 'utf8').includes('job 0'))
    // The count is taken once a command and handed to every task: unset, both
    // tasks read one number; set, they read it; a task's own value wins.
    const told = async (jobs, env) => {
      const prev = process.env.JZ_TEST_JOBS
      if (jobs == null) delete process.env.JZ_TEST_JOBS; else process.env.JZ_TEST_JOBS = jobs
      try {
        const print = ['-e', 'console.log("jobs=" + process.env.JZ_TEST_JOBS)']
        const rs = await runTasks([{ name: 'told-a', args: print }, { name: 'told-b', args: print, env }], { logDir: dir })
        return rs.map(r => readFileSync(r.log, 'utf8').match(/jobs=(.*)/)[1])
      } finally { if (prev == null) delete process.env.JZ_TEST_JOBS; else process.env.JZ_TEST_JOBS = prev }
    }
    const [a, b] = await told()
    ok(/^[1-9]\d*$/.test(a) && a === b, `unset: one count for both tasks (${a}, ${b})`)
    is(await told('3'), ['3', '3'])
    is(await told('3', { JZ_TEST_JOBS: '1' }), ['3', '1'])
    const failed = await runTasks([
      { name: 'exit', args: ['-e', 'process.exit(7)'] },
      { name: 'spawn', command: join(dir, 'absent'), args: [] },
      { name: 'timeout', args: ['-e', 'setInterval(() => {}, 1000)'], timeout: 100 },
    ], { jobs: 1, logDir: dir })
    is(failed[0].code, 7); ok(failed[1].error); is(failed[2].timedOut, true)
    ok(failed.every(r => r.code !== 0))
    if (process.platform !== 'win32') {
      const marker = join(dir, 'orphan')
      const child = `process.on('SIGTERM', () => {}); setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'orphan'), 3500)`
      const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], {stdio:'ignore'}); setInterval(()=>{},1000)`
      const [r] = await runTasks([{ name: 'descendant', args: ['-e', parent], timeout: 300 }], { logDir: dir })
      is(r.timedOut, true)
      await new Promise(r => setTimeout(r, 1600))
      is(existsSync(marker), false, 'timeout terminates even a nested worker that ignores SIGTERM')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}, { timeout: 30000 })
