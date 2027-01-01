// A tree of arrays of random lengths: written here from the task's public description, bundled as the held-out lane bundles a program.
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

// list.js
var require_list = __commonJS({
  "list.js"(exports) {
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
    var { Workload } = require_workload();
    var list = require_list();
    var Storage = class extends Workload {
      work() {
        this.count = 0;
        this.build(7, new list.Random());
        return this.count;
      }
      build(depth, random) {
        this.count++;
        if (depth === 1) return new Array(random.next() % 10 + 1);
        const arr = new Array(4);
        for (let i = 0; i < 4; i++) arr[i] = this.build(depth - 1, random);
        return arr;
      }
      expected(r) {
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
