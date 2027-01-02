// A release names published versions alone. Between releases package.json may take a dependency by its commit
// (watr, its tarball on GitHub), so that a change of it is used here before it is published; whoever installs jz
// from npm gets the version its own package.json names.
import { readFileSync } from 'node:fs'

const { dependencies = {} } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const held = Object.entries(dependencies).filter(([, v]) => /[/:]/.test(v))
if (held.length) {
  console.error(`not published: ${held.map(([name, v]) => `${name} is taken from ${v}`).join(', ')}; publish it and name its version`)
  process.exit(1)
}
