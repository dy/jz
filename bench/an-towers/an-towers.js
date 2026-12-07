// an-towers.js: Are We Fast Yet's harness at 600 inner iterations, towers.js of analogs in Are We Fast Yet's shape (local:.claude/worktrees/tools/lane/awfy),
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

// towers.js
var require_towers = __commonJS({
  "towers.js"(exports) {
    "use strict";
    var { Benchmark } = require_benchmark();
    var Disk = class {
      constructor(size) {
        this.size = size;
        this.next = null;
      }
    };
    var Towers = class extends Benchmark {
      benchmark() {
        this.piles = new Array(3).fill(null);
        this.moves = 0;
        for (let i = 12; i >= 0; i--) this.push(new Disk(i), 0);
        this.moveDisks(13, 0, 1);
        return this.moves;
      }
      push(disk, pile) {
        const top = this.piles[pile];
        if (top !== null && disk.size >= top.size) throw new Error("a larger disk on a smaller");
        disk.next = top;
        this.piles[pile] = disk;
      }
      pop(pile) {
        const top = this.piles[pile];
        if (top === null) throw new Error("an empty pile");
        this.piles[pile] = top.next;
        top.next = null;
        return top;
      }
      moveTop(from, to) {
        this.push(this.pop(from), to);
        this.moves++;
      }
      moveDisks(n, from, to) {
        if (n === 1) this.moveTop(from, to);
        else {
          const other = 3 - from - to;
          this.moveDisks(n - 1, from, other);
          this.moveTop(from, to);
          this.moveDisks(n - 1, other, to);
        }
      }
      verifyResult(r) {
        return r === 8191;
      }
    };
    exports.newInstance = () => new Towers();
  }
});

// entry.js
var newInstance = require_towers().newInstance;

const N_WARMUP = 1
const N_RUNS = 5
const INNER = 600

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
