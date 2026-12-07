// an-queens.js: Are We Fast Yet's harness at 1000 inner iterations, queens.js of analogs in Are We Fast Yet's shape (local:.claude/worktrees/tools/lane/awfy),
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

// queens.js
var require_queens = __commonJS({
  "queens.js"(exports) {
    "use strict";
    var { Benchmark } = require_benchmark();
    var Queens = class extends Benchmark {
      benchmark() {
        let ok = true;
        for (let i = 0; i < 10; i++) ok = ok && this.queens();
        return ok;
      }
      queens() {
        this.freeRows = new Array(8).fill(true);
        this.freeMaxs = new Array(16).fill(true);
        this.freeMins = new Array(16).fill(true);
        this.queenRows = new Array(8).fill(-1);
        return this.place(0);
      }
      place(c) {
        for (let r = 0; r < 8; r++) {
          if (this.free(r, c)) {
            this.queenRows[r] = c;
            this.set(r, c, false);
            if (c === 7) return true;
            if (this.place(c + 1)) return true;
            this.set(r, c, true);
          }
        }
        return false;
      }
      free(r, c) {
        return this.freeRows[r] && this.freeMaxs[c + r] && this.freeMins[c - r + 7];
      }
      set(r, c, v) {
        this.freeRows[r] = v;
        this.freeMaxs[c + r] = v;
        this.freeMins[c - r + 7] = v;
      }
      verifyResult(r) {
        return r;
      }
    };
    exports.newInstance = () => new Queens();
  }
});

// entry.js
var newInstance = require_queens().newInstance;

const N_WARMUP = 1
const N_RUNS = 5
const INNER = 1000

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
