#!/usr/bin/env node

/** The jz command. An installed package runs from one file (scripts/build-dist.mjs), which loads several
 *  times faster than the sources; a checkout, a linked one too, runs its sources, so no build of it is stale.
 *  Node keeps the code it compiled for the next run (Node 22.1). */

import module from 'module'

module.enableCompileCache?.()
const installed = import.meta.url.includes('/node_modules/')
try {
  const { main } = await (installed ? import('./dist/cli.js') : import('./src/cli.js'))
  main(module.createRequire(import.meta.url)('./package.json').version)
} catch (error) {
  console.error(error?.message ?? error)
  process.exit(1)
}
