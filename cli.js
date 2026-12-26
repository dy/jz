#!/usr/bin/env node

/** The jz command. A checkout, a linked one too, runs its sources, so no build of it is stale. An installed
 *  package runs from one file (scripts/build-dist.mjs), which loads several times faster, on the code V8
 *  made of it in earlier runs. */

import { Buffer } from 'node:buffer'
import module from 'node:module'
import v8 from 'node:v8'
import vm from 'node:vm'
import zlib from 'node:zlib'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = module.createRequire(import.meta.url)

/**
 * dist/cli.cjs run from kept code: `{ main, keep }`. V8 compiles a function at its first call, 5,000 to 8,000
 * of them for one program: a sixth of the work of a run. Node's compile cache is made as a file loads, before
 * any call, and holds none of them. So the code is taken at the end of a run (`keep`), and taken again by a run
 * that had to compile much it lacked.
 *
 * It lies in Node's cache directory, which is this Node's and this user's alone (NODE_COMPILE_CACHE moves it,
 * NODE_DISABLE_COMPILE_CACHE turns both off): one file for each place jz is installed, behind the checksums of
 * the source it was made of and of itself. V8 compares a source by its length alone and trusts the rest.
 */
const kept = (dir) => {
  const file = fileURLToPath(new URL('./dist/cli.cjs', import.meta.url)), source = readFileSync(file)
  const path = join(dir, `jz-${zlib.crc32(file).toString(16)}`), sum = zlib.crc32(source)
  let cachedData
  try {
    const was = readFileSync(path), code = was.subarray(8)
    if (was.readUInt32LE(0) === sum && was.readUInt32LE(4) === zlib.crc32(code)) cachedData = code
  } catch { /* none kept yet, or none that reads */ }
  const script = new vm.Script(module.wrap(source.toString('latin1')), { filename: file, cachedData })
  const compiled = () => v8.getHeapCodeStatistics().bytecode_and_metadata_size
  const had = compiled(), exported = { exports: {} }
  script.runInThisContext()(exported.exports, require, exported, file)
  const keep = () => {
    if (compiled() < had * 1.05) return
    const part = `${path}.${process.pid}`
    try {
      const code = script.createCachedData(), head = Buffer.alloc(8)
      head.writeUInt32LE(sum, 0)
      head.writeUInt32LE(zlib.crc32(code), 4)
      writeFileSync(part, Buffer.concat([head, code]))
      renameSync(part, path)
    } catch { rmSync(part, { force: true }) /* a directory that takes no file: the next run compiles again */ }
  }
  return { main: exported.exports.main, keep }
}

try {
  module.enableCompileCache?.()
  const dir = zlib.crc32 && module.getCompileCacheDir?.()
  const { main, keep } = !import.meta.url.includes('/node_modules/') ? await import('./src/cli.js')
    : dir ? kept(dir) : require('./dist/cli.cjs')
  main(require('./package.json').version)
  keep?.()
} catch (error) {
  console.error(error?.message ?? error)
  process.exit(1)
}
