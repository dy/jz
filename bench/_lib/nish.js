// What nish's wasm build links against (its scripts/build.sh, wasi profile): the
// bench's nish-wasm lane builds where both are found (bench/bench.mjs), and the gate
// times it there (test/bench.js).
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** nish's compiler: the release's bin/nish, which finds its build.sh and runtime by the
 *  path it was invoked by (the release archive unpacks to nish-<version>-<platform>/). */
export const NISH_BIN = process.env.NISH_BIN || 'nish'
/** A WASI sysroot, where build.sh looks: WASI_SYSROOT, else its default places. */
export const wasiSysroot = () => [process.env.WASI_SYSROOT, '/usr/lib/wasi-sysroot', '/opt/wasi-sdk/share/wasi-sysroot', '/usr/share/wasi-sysroot']
  .find(d => d && existsSync(join(d, 'lib'))) || null
/** The wasm-ld build.sh links with: the one $CC (else clang) names, beside it or on PATH. */
export const wasmLd = () => {
  const ld = spawnSync(process.env.CC?.trim() || 'clang', ['-print-prog-name=wasm-ld'], { encoding: 'utf8' }).stdout?.trim()
  return ld?.includes('/') && existsSync(ld) ? ld : null
}
