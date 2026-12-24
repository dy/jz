import unusedImports from 'eslint-plugin-unused-imports'

// what every host of the compiler gives it (Node, a browser), beside the language's own names
const HOST = ['console', 'process', 'performance', 'WebAssembly', 'TextEncoder', 'TextDecoder', 'URL', 'DOMException', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']

// A call is made of its arguments by `callNode` (src/ast.js), or keeps the slot of the call it was: an expression set
// bare in the slot reads as two arguments where it is a comma expression.
const BARE_ARGUMENT = "ArrayExpression[elements.0.value='()'] > :nth-child(3):not(ArrayExpression, Literal, MemberExpression[property.value=2])"

export default [{
  ignores: ['**/node_modules/**', 'dist/**', '.work/**', 'test/test262/**', 'assets/sprae.js'],
}, {
  files: ['*.js', 'src/**/*.js', 'jzify/**/*.js', 'module/**/*.js'],
  languageOptions: { globals: Object.fromEntries(HOST.map(name => [name, 'readonly'])) },
  linterOptions: { reportUnusedDisableDirectives: 'off' },
  plugins: { 'unused-imports': unusedImports },
  rules: { 'unused-imports/no-unused-imports': 'error', 'no-undef': 'error' },
}, {
  files: ['module/**/*.js', 'src/{compile,ir,kind,summary,type}/**/*.js', 'src/kind.js'],
  rules: { 'no-restricted-syntax': ['error', { selector: BARE_ARGUMENT, message: 'make the call with callNode (src/ast.js)' }] },
}]
