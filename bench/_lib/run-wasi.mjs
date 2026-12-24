#!/usr/bin/env node
// Runs a WASI Preview-1 wasm (a Rust/Go/Zig/C/nish/Blood rival compiled to wasm32-wasi) in
// node's V8 engine — the SAME wasm engine jz's output runs in, so the comparison
// is wasm-vs-wasm, apples-to-apples (not wasm-vs-native). The rival is a standalone
// self-timing program that prints `median_us=… checksum=…` to stdout, parsed by bench.mjs.
import { WASI } from 'node:wasi'
import { readFileSync } from 'node:fs'
import { passes } from './passes.js'

const file = process.argv[2]
if (!file) { console.error('usage: run-wasi.mjs <kernel.wasm>'); process.exit(2) }

const mod = await WebAssembly.compile(readFileSync(file))
// a pass is a fresh instance of the one compiled module (a WASI instance starts once)
await passes(() => {
  // argv[0] is the module, as wasmtime gives it: with no argument at all node:wasi
  // answers args_get with EINVAL (28), and a wasi-libc program whose main takes argc
  // and argv (nish's runtime) exits 71 before main runs.
  const wasi = new WASI({ version: 'preview1', args: [file], returnOnExit: true })
  // Blood's std reads the clock through wasi-libc's wrapper `__wasi_clock_time_get`, and
  // its build links no libc: left undefined, the wrapper is an import of module `env`,
  // answered by the WASI call it wraps, of the same signature.
  const env = { __wasi_clock_time_get: wasi.wasiImport.clock_time_get }
  wasi.start(new WebAssembly.Instance(mod, { ...wasi.getImportObject(), env }))
})
