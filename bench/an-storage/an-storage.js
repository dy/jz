// an-storage.js: Are We Fast Yet's harness at 1000 inner iterations, storage.js of analogs in Are We Fast Yet's shape (local:.claude/worktrees/tools/lane/awfy),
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

// som.js
var require_som = __commonJS({
  "som.js"(exports) {
    "use strict";
    var Vector = class {
      constructor(size) {
        this.storage = new Array(size === void 0 ? 4 : size);
        this.firstIdx = 0;
        this.lastIdx = 0;
      }
      append(elem) {
        if (this.lastIdx >= this.storage.length) {
          const bigger = new Array(this.storage.length * 2);
          for (let i = 0; i < this.storage.length; i += 1) bigger[i] = this.storage[i];
          this.storage = bigger;
        }
        this.storage[this.lastIdx] = elem;
        this.lastIdx += 1;
      }
      forEach(fn) {
        for (let i = this.firstIdx; i < this.lastIdx; i += 1) fn(this.storage[i]);
      }
      size() {
        return this.lastIdx - this.firstIdx;
      }
    };
    var Random = class {
      constructor() {
        this.seed = 74755;
      }
      next() {
        this.seed = this.seed * 1309 + 13849 & 65535;
        return this.seed;
      }
    };
    exports.Vector = Vector;
    exports.Random = Random;
  }
});

// storage.js
var require_storage = __commonJS({
  "storage.js"(exports) {
    "use strict";
    var { Benchmark } = require_benchmark();
    var som = require_som();
    var Storage = class extends Benchmark {
      benchmark() {
        this.count = 0;
        this.build(7, new som.Random());
        return this.count;
      }
      build(depth, random) {
        this.count++;
        if (depth === 1) return new Array(random.next() % 10 + 1);
        const arr = new Array(4);
        for (let i = 0; i < 4; i++) arr[i] = this.build(depth - 1, random);
        return arr;
      }
      verifyResult(r) {
        return r === 5461;
      }
    };
    exports.newInstance = () => new Storage();
  }
});

// entry.js
var newInstance = require_storage().newInstance;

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
