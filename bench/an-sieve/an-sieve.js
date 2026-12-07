// an-sieve.js: Are We Fast Yet's harness at 3000 inner iterations, sieve.js of analogs in Are We Fast Yet's shape (local:.claude/worktrees/tools/lane/awfy),
// bundled by scripts/heldout.mjs: the program's own code, nothing rewritten. Generated
// in the held-out workflow from the pinned files; never edited, never committed.
import { medianUs, mix, printResult } from '../_lib/benchlib.js'

var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};

// benchmark.js
var require_benchmark = __commonJS({
  "benchmark.js"(exports) {
    "use strict";
    var Benchmark = class {
      innerBenchmarkLoop(innerIterations) {
        for (let i = 0; i < innerIterations; i += 1) {
          if (!this.verifyResult(this.benchmark(), innerIterations)) {
            return false;
          }
        }
        return true;
      }
      benchmark() {
        throw new Error("subclass responsibility");
      }
      verifyResult() {
        throw new Error("subclass responsibility");
      }
    };
    exports.Benchmark = Benchmark;
  }
});

// sieve.js
var require_sieve = __commonJS({
  "sieve.js"(exports) {
    "use strict";
    var { Benchmark } = require_benchmark();
    var Sieve = class extends Benchmark {
      benchmark() {
        const flags = new Array(5e3);
        flags.fill(true);
        return this.sieve(flags, 5e3);
      }
      sieve(flags, size) {
        let primes = 0;
        for (let i = 2; i <= size; i++) {
          if (flags[i - 1]) {
            primes++;
            let k = i + i;
            while (k <= size) {
              flags[k - 1] = false;
              k += i;
            }
          }
        }
        return primes;
      }
      verifyResult(r) {
        return r === 669;
      }
    };
    exports.newInstance = () => new Sieve();
  }
});

// entry.js
var newInstance = require_sieve().newInstance;

const N_WARMUP = 1
const N_RUNS = 5
const INNER = 3000

const run = () => {
  const bench = newInstance()
  let h = 0x811c9dc5 | 0
  for (let i = 0; i < N_WARMUP; i++) h = mix(h, bench.innerBenchmarkLoop(INNER) ? 1 : 0)
  const samples = new Float64Array(N_RUNS)
  for (let i = 0; i < N_RUNS; i++) {
    const t0 = performance.now()
    const verified = bench.innerBenchmarkLoop(INNER)
    samples[i] = performance.now() - t0
    h = mix(h, verified ? 1 : 0)
  }
  printResult(medianUs(samples), h >>> 0, INNER, 1, N_RUNS)
}

export { run as main }
