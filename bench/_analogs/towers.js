// The towers of Hanoi over linked disks: written here from the task's public description, bundled as the held-out lane bundles a program.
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

// towers.js
var require_towers = __commonJS({
  "towers.js"(exports) {
    "use strict";
    var { Workload } = require_workload();
    var Disk = class {
      constructor(size) {
        this.size = size;
        this.next = null;
      }
    };
    var Towers = class extends Workload {
      work() {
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
      expected(r) {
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
