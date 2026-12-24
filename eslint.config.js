import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import unusedImports from 'eslint-plugin-unused-imports'

// what every host of the compiler gives it (Node, a browser), beside the language's own names
const HOST = ['console', 'process', 'performance', 'WebAssembly', 'TextEncoder', 'TextDecoder', 'URL', 'DOMException', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']

// A call is made of its arguments by `callNode` (src/ast.js), or keeps the slot of the call it was: an expression set
// bare in the slot reads as two arguments where it is a comma expression.
const BARE_ARGUMENT = "ArrayExpression[elements.0.value='()'] > :nth-child(3):not(ArrayExpression, Literal, MemberExpression[property.value=2])"

// A module that imports itself through others has no one order to run its statements in: jz refuses it, in the
// compiler's own source too, where Node runs it.
const SOURCE = /^(?:import|export)\b[^'"]*?\bfrom\s*'(\.[^']+)'|^import\s*'(\.[^']+)'/gm
const read = new Map()
const importsOf = (file) => {
  if (!read.has(file)) read.set(file, existsSync(file)
    ? [...readFileSync(file, 'utf8').matchAll(SOURCE)].map(([, from, bare]) => resolve(dirname(file), from ?? bare)) : [])
  return read.get(file)
}
/** The modules by which `from` leads to `to`, or null. */
const wayTo = (from, to, seen = new Set()) => {
  if (from === to) return [to]
  if (seen.has(from)) return null
  seen.add(from)
  for (const next of importsOf(from)) {
    const rest = wayTo(next, to, seen)
    if (rest) return [from, ...rest]
  }
  return null
}
const noCycle = { create: (context) => {
  const at = (node) => {
    const path = node.source?.value
    const way = path?.startsWith('.') && wayTo(resolve(dirname(context.filename), path), context.filename)
    if (way) context.report({ node, message: `a circular import, through ${way.map(p => p.slice(import.meta.dirname.length + 1)).join(' -> ')}` })
  }
  return { ImportDeclaration: at, ExportNamedDeclaration: at, ExportAllDeclaration: at }
} }

export default [{
  ignores: ['**/node_modules/**', 'dist/**', '.work/**', 'test/test262/**', 'assets/sprae.js'],
}, {
  files: ['*.js', 'src/**/*.js', 'jzify/**/*.js', 'module/**/*.js'],
  languageOptions: { globals: Object.fromEntries(HOST.map(name => [name, 'readonly'])) },
  linterOptions: { reportUnusedDisableDirectives: 'off' },
  plugins: { 'unused-imports': unusedImports, jz: { rules: { 'no-cycle': noCycle } } },
  rules: { 'unused-imports/no-unused-imports': 'error', 'no-undef': 'error', 'jz/no-cycle': 'error' },
}, {
  files: ['module/**/*.js', 'src/{compile,ir,kind,summary,type}/**/*.js', 'src/kind.js'],
  rules: { 'no-restricted-syntax': ['error', { selector: BARE_ARGUMENT, message: 'make the call with callNode (src/ast.js)' }] },
}]
