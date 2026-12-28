#!/usr/bin/env node
/** Build and validate the jz compiler. Optional first argument: output path. */
import { writeFileSync, mkdirSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import { compileInternal } from '../src/compiler.js'
import jzify from '../jzify/index.js'
import { resolveSelfCompileBuild } from './build-profile.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = resolve(process.argv[2] || resolve(ROOT, 'dist/jz.wasm'))
const OUT_DIR = dirname(OUT)

// Build from scripts/self.js: its default export is `compileSelf`, the whole jz
// pipeline (parse → jzify → prepare → compile → watr-encode) as one source→bytes
// function. The resulting wasm's `default(source)` is jz, compiled by jz — no host
// help needed (the wasm parses and encodes too).
//
// Graph resolution, build-time specialization, and compact compiler-runtime
// collection layout are shared with build-dist.mjs via resolveSelfCompileBuild.
// Both builders consume the identical profile.
const t0 = Date.now()
// The compiler artifact defaults to level 1 with the arena rewind and the
// compaction on (build-profile.mjs SELF_OPTIMIZE). Higher tiers spend gigabytes
// optimizing compiler-only SIMD and peephole candidates before encoding; level
// 1 keeps the essential cleanup while the hosted compiler still applies each
// user program's requested optimization profile. Override for diagnosis.
// packData corruption was root-caused watr-side (isDroppable ';'-comment guard,
// fixed in watr 5.1.1 with byte-image regression tests) — full default config again.
//
// Speed-tier presets carry watr profile:'speed' by default now (outline/tailmerge/
// rettail off — measured on the 22-case corpus: geomean 1.433→1.316, 22/22; +19%
// kernel bytes, irrelevant for the compiler artifact). No special config needed.
// Snapshot initialization once at build time. The final artifact reuses the
// probe's encoded function bodies and bakes its heap/globals into declarations;
// instantiation needs no table-building work. Snapshotting remains enabled.
// JZ_SELF_COMPILE_SNAPSHOT=0 is available for diagnostic A/B use.
// watrGuard:false — skip watr's size-revert guard (two full encodes of the
// 6.6MB kernel ≈ 12s of the build, measured by CPU profile: instrSize/
// localidx/codeItemSize self-time). The kernel is a controlled artifact
// whose size test/perf pins track; the guard's never-inflate policing is
// redundant here. No-op until watr >5.2.3 lands the option.
const profile = resolveSelfCompileBuild()
console.log('resolved self-compile graph…', Object.keys(profile.graph.modules).length, 'modules')
// The bootstrap profile's flags (collection compaction, helper counters) are internal ones.
const wasm = compileInternal(profile.graph.code, {
  host: 'js', // The compiler artifact's host is independent of the test matrix.
  _open: false, // (closed classes: source the closed model refuses is an error here, not a slower compiler)
  modules: profile.graph.modules,
  memory: profile.memory,
  optimize: profile.optimize,
  _hostNames: false, // it is run without imports: no `process` to ask of (src/prepare/handlers.js hostNamed)
  _compactCollections: profile.compactCollections,
  helperCounters: profile.helperCounters,
  helperCallsites: profile.helperCallsites,
}, jzify)
console.log('compiled', wasm.byteLength, 'bytes in', Date.now() - t0, 'ms')
new WebAssembly.Module(wasm)
mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(OUT, wasm)
console.log('wrote', OUT)
