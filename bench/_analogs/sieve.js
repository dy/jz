// A sieve of flags: written here from the task's public description, bundled as the held-out lane bundles a program.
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

// sieve.js
var require_sieve = __commonJS({
  "sieve.js"(exports) {
    "use strict";
    var { Workload } = require_workload();
    var Sieve = class extends Workload {
      work() {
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
      expected(r) {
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
