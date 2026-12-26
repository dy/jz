// Shared benchmark evidence — row validity, paired ratios, and the landing's bench-row figures
// (`figure`), computed from the bench page's dataset with the same rules as the bench page.
// Rows count only with `ok` or the documented `fma` checksum. Failed, wrong, and
// unclassified rows are not evidence for speed, size, or memory comparisons.
// Every case enters every aggregate: the chart, the page's geomeans and stats, the README
// table and the landing's figures below. A case's row counts where its checksum is accepted.

// The bench page's live runner, shared with bench/bench.mjs's web emit. A case that imports
// more than the benchmark library runs from bench/web/<case>.js, the one-module bundle the
// emit writes beside its wasm: the site serves no node_modules. jz runs nowhere in the page:
// its wasm is the compiler compiled by itself, a multi-megabyte build of most of an hour.
export const WEB_BUNDLED = new Set(['watr', 'jessie', 'webaudio', 'polytri', 'worley', 'fabrik', 'quatmul',
  'threescene', 'threeanim', 'threecull', 'threegeom'])
export const NO_WEB = new Set(['jz'])

// The tools a lane's rows were built and run by, as the dataset's `meta.versions` keys them;
// a lane not listed is one tool of its own name. bench/bench.mjs keeps a partial refresh from
// relabelling rows it did not measure; the bench page names each lane's versions.
export const TARGET_VERSIONS = {
  v8: ['node'], as: ['asc', 'node'], 'porf-native': ['porffor'], nat: ['clang'],
  jz: ['jz', 'watr', 'node'], 'jz-base': ['node'], 'jz-wasmtime': ['jz', 'watr', 'wasmtime'],
  'qjs-wasi': ['quickjs-ng', 'node'], 'componentize-qjs': ['componentize-qjs', 'wasmtime'],
  'componentize-js': ['componentize-js', 'wasmtime'], js2wasm: ['js2wasm', 'node'],
  'jz-w2c': ['jz', 'watr', 'clang'], 'jz-w2c2': ['jz', 'watr', 'clang'], 'jz-exact': ['jz', 'watr', 'node'],
  'c-wasm': ['zig', 'node'], 'c-wasm-fast': ['zig', 'node'], 'rust-wasm': ['rust', 'node'], 'go-wasm': ['go', 'node'], 'zig-wasm': ['zig', 'node'],
  wat: ['node'], jawsm: ['node'], javy: ['node'], tinygo: ['tinygo', 'node'], 'nish-wasm': ['nish-wasm', 'node'], 'blood-wasm': ['blood-wasm', 'node'],
  'ftlc-wasm': ['ftlc-wasm', 'node'], 'bloodjs-aot-wasm': ['bloodjs-aot-wasm', 'node'],
  tslang: ['tslang', 'clang'], tov: ['tov', 'clang'],
}

export const classifyBenchmarkChecksum = (checksum, reference, fma) =>
  (Array.isArray(fma) ? fma.some(value => value != null && checksum === value) : fma != null && checksum === fma) ? 'fma'
    : reference == null ? 'unclassified'
      : checksum === reference ? 'ok' : 'DIFF'

export const correctBenchmarkRow = row => !!row && row.status == null &&
  (row.parity === 'ok' || row.parity === 'fma')

export const timedBenchmarkRow = row => correctBenchmarkRow(row) &&
  row.medianUs > 0 && Number.isFinite(row.medianUs)

// A row's time against `rival`'s. A lane that could not settle (`settled: false`: a JS lane
// on a case whose main carries state between calls, bench/README.md) was timed on its first
// pass, so against it each side's first pass (`firstUs`) is the like-for-like time.
export const pairedUs = (row, rival) =>
  row.settled === false || rival.settled === false ? row.firstUs ?? row.medianUs : row.medianUs

// Paired measurements only: target / JZ. Used by the corpus columns and headlines.
export function benchmarkRatio(cases, target, metric, base = 'jz') {
  let sum = 0, n = 0
  for (const c of cases) {
    const j = c.targets[base], r = c.targets[target]
    if (!correctBenchmarkRow(j) || !correctBenchmarkRow(r)) continue
    const [a, b] = metric === 'medianUs' ? [pairedUs(j, r), pairedUs(r, j)] : [j[metric], r[metric]]
    if (!(a > 0 && b > 0 && Number.isFinite(a) && Number.isFinite(b))) continue
    sum += Math.log(b) - Math.log(a); n++
  }
  return n ? { geo: Math.exp(sum / n), n } : null
}

const corpus = results => Object.values(results.cases || {})
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? (s[s.length >> 1] + s[(s.length - 1) >> 1]) / 2 : null }
const sizeRatios = (cases, tgt) => { const a = []; for (const c of cases) { const t = c.targets; if (correctBenchmarkRow(t.jz) && correctBenchmarkRow(t[tgt]) && t.jz.bytes > 0 && t[tgt].bytes > 0 && Number.isFinite(t.jz.bytes) && Number.isFinite(t[tgt].bytes)) a.push(t.jz.bytes / t[tgt].bytes) } return a }

// The dataset both the landing's figures and the bench page's plain view read, so they agree:
// the newer by the date each was measured, the reference run's (results.json) on a tie, else the
// weekly CI run's (results-ci.json). A missing dataset is never the newer.
export const measuredAt = d => d?.meta ? Date.parse(String(d.meta.date).replace(' UTC', 'Z').replace(' ', 'T')) || 0 : -1
export const newerDataset = (reference, ci) => measuredAt(ci) > measuredAt(reference) ? 'ci' : 'reference'

// One figure for the landing's bench row: JZ ÷ target in the named quantity — speed (target time ÷ JZ
// time, geomean: above 1 = JZ faster), memory (JZ RSS ÷ target RSS, geomean: below 1 = less) or size
// (JZ bytes ÷ target bytes, median: below 1 = smaller). `base` picks the JZ lane — 'jz-w2c' (JZ built
// natively) for like-for-like memory against native binaries. Null when unmeasured.
export function figure(results, quantity, target, base = 'jz') {
  const cases = corpus(results)
  if (quantity === 'size') return median(sizeRatios(cases, target))
  const r = benchmarkRatio(cases, target, quantity === 'speed' ? 'medianUs' : 'memKb', base)
  return r ? (quantity === 'speed' ? r.geo : 1 / r.geo) : null
}

// The substrate-class glyphs (JS / WASM / native), shared by the landing strip, the REPL tabs
// and the bench, so a class reads the same mark everywhere. Each mark carries its own colours
// (the official JS and WebAssembly logos: dark letters on yellow, white on violet), so it looks
// the same on any background. Lives here — the one module every page already imports.
export const CLS_ICO = {
  js: `<svg class="cico cls-js" viewBox="0 0 24 24" aria-hidden="true"><title>JS</title><path fill="#F7DF1E" d="M0 0h24v24H0z"/><path fill="#000" d="M22.034 18.276c-.175-1.095-.888-2.015-3.003-2.873-.736-.345-1.554-.585-1.797-1.14-.091-.33-.105-.51-.046-.705.15-.646.915-.84 1.515-.66.39.12.75.42.976.9 1.034-.676 1.034-.676 1.755-1.125-.27-.42-.404-.601-.586-.78-.63-.705-1.469-1.065-2.834-1.034l-.705.089c-.676.165-1.32.525-1.71 1.005-1.14 1.291-.811 3.541.569 4.471 1.365 1.02 3.361 1.244 3.616 2.205.24 1.17-.87 1.545-1.966 1.41-.811-.18-1.26-.586-1.755-1.336l-1.83 1.051c.21.48.45.689.81 1.109 1.74 1.756 6.09 1.666 6.871-1.004.029-.09.24-.705.074-1.65l.046.067zm-8.983-7.245h-2.248c0 1.938-.009 3.864-.009 5.805 0 1.232.063 2.363-.138 2.711-.33.689-1.18.601-1.566.48-.396-.196-.597-.466-.83-.855-.063-.105-.11-.196-.127-.196l-1.825 1.125c.305.63.75 1.172 1.324 1.517.855.51 2.004.675 3.207.405.783-.226 1.458-.691 1.811-1.411.51-.93.402-2.07.397-3.346.012-2.054 0-4.109 0-6.179l.004-.056z"/></svg>`,
  wasm: `<svg class="cico cls-wasm" viewBox="0 0 24 24" aria-hidden="true"><title>WASM</title><path fill="#654FF0" d="M14.745,0c0,0.042,0,0.085,0,0.129c0,1.52-1.232,2.752-2.752,2.752c-1.52,0-2.752-1.232-2.752-2.752 c0-0.045,0-0.087,0-0.129H0v24h24V0H14.745z"/><path fill="#fff" fill-rule="evenodd" d="M11.454,21.431l-1.169-5.783h-0.02l-1.264,5.783H7.39l-1.824-8.497h1.59l1.088,5.783 h0.02l1.311-5.783h1.487l1.177,5.854h0.02l1.242-5.854h1.561l-2.027,8.497H11.454z M20.209,21.431l-0.542-1.891h-2.861l-0.417,1.891 h-1.59l2.056-8.497h2.509l2.5,8.497H20.209z M17.812,15.028l-0.694,3.118h2.159l-0.796-3.118H17.812z"/></svg>`,
  // native = a terminal: a dark square with a light >_ prompt, a square silhouette like the two brand marks
  native: `<svg class="cico cls-native" viewBox="0 0 24 24" aria-hidden="true"><title>native</title><rect fill="#232428" width="24" height="24"/><path fill="none" stroke="#B7B7C1" stroke-width="2.6" d="M5 18.735l4.134-4.134-4.134-4.134"/><path fill="none" stroke="#B7B7C1" stroke-width="2.2" d="M11.124 19.5h8.124"/></svg>`,
}
