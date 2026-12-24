import unusedImports from 'eslint-plugin-unused-imports'

// what every host of the compiler gives it (Node, a browser), beside the language's own names
const HOST = ['console', 'process', 'performance', 'WebAssembly', 'TextEncoder', 'TextDecoder', 'URL', 'DOMException', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']

export default [{
  ignores: ['**/node_modules/**', 'dist/**', '.work/**', 'test/test262/**', 'assets/sprae.js'],
}, {
  files: ['*.js', 'src/**/*.js', 'jzify/**/*.js', 'module/**/*.js'],
  languageOptions: { globals: Object.fromEntries(HOST.map(name => [name, 'readonly'])) },
  linterOptions: { reportUnusedDisableDirectives: 'off' },
  plugins: { 'unused-imports': unusedImports },
  rules: { 'unused-imports/no-unused-imports': 'error', 'no-undef': 'error' },
}]
