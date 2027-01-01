// Permutations by recursion over a field: written here from the task's public description, bundled as the held-out lane bundles a program.
import { medianUs, mix, printResult } from '../_lib/benchlib.js'

var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};

// workload.js
var require_workload = __commonJS({
  "workload.js"(exports) {
    "use strict";
    var Workload = class {
      rounds(times) {
        for (let i = 0; i < times; i += 1) {
          if (!this.expected(this.work(), times)) {
            return false;
          }
        }
        return true;
      }
      work() {
        throw new Error("subclass responsibility");
      }
      expected() {
        throw new Error("subclass responsibility");
      }
    };
    exports.Workload = Workload;
  }
});

// permute.js
var require_permute = __commonJS({
  "permute.js"(exports) {
    "use strict";
    var { Workload } = require_workload();
    var Permute = class extends Workload {
      work() {
        this.count = 0;
        this.v = new Array(6).fill(0);
        this.permute(6);
        return this.count;
      }
      permute(n) {
        this.count++;
        if (n !== 0) {
          const n1 = n - 1;
          this.permute(n1);
          for (let i = n1; i >= 0; i--) {
            this.swap(n1, i);
            this.permute(n1);
            this.swap(n1, i);
          }
        }
      }
      swap(i, j) {
        const t = this.v[i];
        this.v[i] = this.v[j];
        this.v[j] = t;
      }
      expected(r) {
        return r === 8660;
      }
    };
    exports.newInstance = () => new Permute();
  }
});

// entry.js
var newInstance = require_permute().newInstance;

const N_WARMUP = 1
const N_RUNS = 5
const INNER = 1000

const run = () => {
  const bench = newInstance()
  let h = 0x811c9dc5 | 0
  for (let i = 0; i < N_WARMUP; i++) h = mix(h, bench.rounds(INNER) ? 1 : 0)
  const samples = new Float64Array(N_RUNS)
  for (let i = 0; i < N_RUNS; i++) {
    const t0 = performance.now()
    const verified = bench.rounds(INNER)
    samples[i] = performance.now() - t0
    h = mix(h, verified ? 1 : 0)
  }
  printResult(medianUs(samples), h >>> 0, INNER, 1, N_RUNS)
}

export { run as main }
