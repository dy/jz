// BloodJS (bona-sh/bloodjs), one `bloodjs` command run two ways by the bench's lanes
// (bench/bench.mjs): `bloodjs`, its interpreter, takes the flat script; `bloodjs-aot`
// and `bloodjs-aot-wasm` compile the case ahead of time, `bloodjs --aot` to Blood source
// and Blood (blood.js) to an executable or WebAssembly.
//
// `--aot` compiles a module of `export const systems = [{ run(ctx) }]`, which an app
// steps: it has no `main`, clock, console or strings. What a case needs of its host is
// bound here, the same for every case, and the case's own code is given unchanged.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bloodPackage } from './blood.js'

const LIB = dirname(fileURLToPath(import.meta.url))

export const BLOODJS_BIN = process.env.BLOODJS_BIN || 'bloodjs'
/** The command prints no version: a pinned install is named for its release
 *  (`bloodjs-0.5.1`, scripts/install-bloodjs.sh), and the file's SHA-256 identifies any. */
export const bloodjsIdentity = () => {
  try {
    const bin = realpathSync(BLOODJS_BIN.includes('/') ? BLOODJS_BIN : spawnSync('which', [BLOODJS_BIN], { encoding: 'utf8' }).stdout.trim())
    const release = basename(bin).match(/^bloodjs-(\d[\w.]*)$/)?.[1]
    return `bloodjs${release ? ` ${release}` : ''} (sha256 ${createHash('sha256').update(readFileSync(bin)).digest('hex').slice(0, 12)})`
  } catch { return null }
}

// benchlib.js with the functions aot-benchlib.js writes otherwise taken from there: the
// float checksums view a Float64Array's bytes and printResult builds a string, neither
// of which `--aot` has.
const aotBenchlib = () => {
  const own = readFileSync(join(LIB, 'aot-benchlib.js'), 'utf8')
  const kept = [...own.matchAll(/^export let (\w+)/gm)].reduce(
    (lib, [, name]) => lib.replace(new RegExp(`^export let ${name} = [\\s\\S]*?^}\\n`, 'm'), ''),
    readFileSync(join(LIB, 'benchlib.js'), 'utf8'))
  return (kept + own).replace(/^export let\b/gm, 'const')
}

// The clock is module state: a call that writes it is one the compiler neither folds nor
// drops, and bindClock puts the host's clock in the write.
const CLOCK = 'let __jzClock = 0\nconst performance = { now: () => { __jzClock = __jzClock + 0.5; return __jzClock } }\n'

/** The module `--aot` compiles: `source` (the case, its benchlib import and exports
 *  stripped) with its `entry` as the one system. The five numbers printResult keeps leave
 *  by `ctx.transforms`, a Float32Array, in 16-bit halves, which bloodjs.blood prints. */
export const aotModule = (source, entry) => `${CLOCK}${aotBenchlib()}
${source}
export const systems = [{ name: 'main', run(ctx) {
  ${entry}()
  const io = ctx.transforms
${[0, 1, 2, 3, 4].map(i => `  io[${2 * i}] = __jzResult${i} & 65535; io[${2 * i + 1}] = __jzResult${i} >>> 16`).join('\n')}
} }]
`

const TICK = /s\.js___jzClock = \(s\.js___jzClock \+ 0\.5f64\)/g
const HEAD = /^(?:priv|pub) fn ([\w.]+)\(.*\)(?: -> [^{]+)? \{$/gm

/** `--aot`'s Blood source in the bench's package, reading the host's clock where the
 *  module's stood. Blood refuses a clock its callers do not declare, so the functions
 *  that reach it (the entry and what holds the timed loop) say `needs { std.sys.Clock }`;
 *  no other line changes. */
export const bindClock = blood => {
  if (!blood.match(TICK)) throw Error('the clock is not in the source `bloodjs --aot` wrote')
  const src = blood.replace(/^namespace bloodjs_aot$/m, 'namespace bench')
    .replace(TICK, 's.js___jzClock = std.sys.Clock.now().to_f64() / 1000000.0')
  const fns = [...src.matchAll(HEAD)].map((m, i, all) => ({ name: m[1], body: src.slice(m.index + m[0].length, all[i + 1]?.index) }))
  const timed = new Set(fns.filter(f => f.body.includes('std.sys.Clock.now()')).map(f => f.name))
  for (let n = 0; n < timed.size;) {
    n = timed.size
    for (const f of fns) if ([...f.body.matchAll(/([\w.]+)\(/g)].some(([, callee]) => timed.has(callee))) timed.add(f.name)
  }
  return src.replace(HEAD, (head, name) => timed.has(name) ? head.replace(/ \{$/, ' needs { std.sys.Clock } {') : head)
}

/** `dir` made the Blood package of the source at `aot`: it, the shared helpers and the
 *  `main` that steps it once (bloodjs.blood). */
export const aotPackage = (dir, aot, wasm = false) => {
  writeFileSync(aot, bindClock(readFileSync(aot, 'utf8')))
  bloodPackage(dir, aot, wasm)
  copyFileSync(join(LIB, 'bloodjs.blood'), join(dir, 'bloodjs.blood'))
  return dir
}
