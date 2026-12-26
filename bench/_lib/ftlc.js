// FTLC (rysana-os/ftlc): a C and C++ compiler with its own code generators, one static
// executable a target. The bench's `ftlc` and `ftlc-wasm` lanes build the C ports with
// them (bench/bench.mjs), and the gate times the wasm (test/bench.js).

/** The compiler for the machine it runs on: a release's file. */
export const FTLC_BIN = process.env.FTLC_BIN || 'ftlc'
/** The one for WebAssembly, which no release holds: scripts/install-ftlc.sh builds it
 *  from the release's source. */
export const FTLC_WASM_BIN = process.env.FTLC_WASM_BIN || 'ftlc-wasm32-wasi'
