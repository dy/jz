// Blood's compiler (anomalyco/blood) and the two LLVM tools its build calls: the bench's
// `blood` and `blood-wasm` lanes build where they are found (bench/bench.mjs), and the
// gate times the wasm there (test/bench.js).
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Blood's compiler: the release's `blood`, beside its std-store/. */
export const BLOOD_BIN = process.env.BLOOD_BIN || 'blood'
const found = cmd => cmd.includes('/') ? existsSync(cmd) && cmd : spawnSync('which', [cmd], { encoding: 'utf8' }).stdout?.trim() || null
/** The clang (16 or newer) Blood hands its LLVM IR to: BLOOD_CC, else the one on PATH. Blood
 *  itself also looks through LLVM's install directories; the lanes name the tool, so that
 *  the evidence records the one that built them. */
export const bloodCc = () => found(process.env.BLOOD_CC?.trim() || 'clang') || null
/** The wasm-ld it links WebAssembly with, no older than that clang: BLOOD_WASM_LD, else the
 *  one clang names, else the one on PATH. */
export const bloodWasmLd = () => {
  if (process.env.BLOOD_WASM_LD?.trim()) return found(process.env.BLOOD_WASM_LD.trim()) || null
  const cc = bloodCc()
  const beside = cc && spawnSync(cc, ['-print-prog-name=wasm-ld'], { encoding: 'utf8' }).stdout?.trim()
  return beside && found(beside) || null
}

/** Blood builds packages, not files: `dir` made one of the port and the shared helpers
 *  (bench.blood), both of namespace `bench`, whose `main` is the port's. The WebAssembly
 *  package lets the clock's wrapper stay undefined, an import run-wasi.mjs answers: Blood
 *  links no wasi-libc, which would define it. */
export const bloodPackage = (dir, port, wasm = false) => {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), 'bench.blood'), join(dir, 'bench.blood'))
  copyFileSync(port, join(dir, basename(port)))
  writeFileSync(join(dir, 'package.blood'), `Package {
    name: "bench"
    version: "0.1.0"
    entry: "bench.main"
${wasm ? '    ffi: Ffi { common: Link { ld_flags: ["--allow-undefined"] } }\n' : ''}}
`)
  return dir
}
