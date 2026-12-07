// an-richards.js: Are We Fast Yet's harness at 100 inner iterations, richards.js of analogs in Are We Fast Yet's shape (local:.claude/worktrees/tools/lane/awfy),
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

// richards.js
var require_richards = __commonJS({
  "richards.js"(exports) {
    "use strict";
    var { Benchmark } = require_benchmark();
    var IDLE = 0;
    var WORKER = 1;
    var HANDLER_A = 2;
    var HANDLER_B = 3;
    var DEVICE_A = 4;
    var DEVICE_B = 5;
    var K_DEVICE = 0;
    var K_WORK = 1;
    var Packet = class {
      constructor(link, id, kind) {
        this.link = link;
        this.id = id;
        this.kind = kind;
        this.datum = 0;
        this.data = [0, 0, 0, 0];
      }
    };
    var append = (packet, queue) => {
      packet.link = null;
      if (queue === null) return packet;
      let p = queue;
      while (p.link !== null) p = p.link;
      p.link = packet;
      return queue;
    };
    var Task = class {
      constructor(link, id, priority, input, waiting, fn, record) {
        this.link = link;
        this.id = id;
        this.priority = priority;
        this.input = input;
        this.pending = input !== null;
        this.waiting = waiting;
        this.held = false;
        this.fn = fn;
        this.record = record;
      }
    };
    var IdleRecord = class {
      constructor() {
        this.control = 1;
        this.count = 1e4;
      }
    };
    var WorkerRecord = class {
      constructor() {
        this.destination = HANDLER_A;
        this.count = 0;
      }
    };
    var HandlerRecord = class {
      constructor() {
        this.workIn = null;
        this.deviceIn = null;
      }
    };
    var DeviceRecord = class {
      constructor() {
        this.pending = null;
      }
    };
    var Richards = class extends Benchmark {
      benchmark() {
        this.list = null;
        this.current = null;
        this.currentId = 0;
        this.table = new Array(6).fill(null);
        this.queued = 0;
        this.holds = 0;
        this.add(IDLE, 0, null, false, (packet, r) => {
          r.count--;
          if (r.count === 0) return this.holdSelf();
          if ((r.control & 1) === 0) {
            r.control = r.control >> 1;
            return this.release(DEVICE_A);
          }
          r.control = r.control >> 1 ^ 53256;
          return this.release(DEVICE_B);
        }, new IdleRecord());
        let q = new Packet(null, WORKER, K_WORK);
        q = new Packet(q, WORKER, K_WORK);
        this.add(WORKER, 1e3, q, true, (packet, r) => {
          if (packet === null) return this.wait();
          r.destination = r.destination === HANDLER_A ? HANDLER_B : HANDLER_A;
          packet.id = r.destination;
          packet.datum = 0;
          for (let i = 0; i < 4; i++) {
            r.count++;
            if (r.count > 26) r.count = 1;
            packet.data[i] = 64 + r.count;
          }
          return this.queue(packet);
        }, new WorkerRecord());
        const handler = (packet, r) => {
          if (packet !== null) {
            if (packet.kind === K_WORK) r.workIn = append(packet, r.workIn);
            else r.deviceIn = append(packet, r.deviceIn);
          }
          if (r.workIn !== null) {
            const work = r.workIn, count = work.datum;
            if (count >= 4) {
              r.workIn = work.link;
              return this.queue(work);
            }
            if (r.deviceIn !== null) {
              const dev = r.deviceIn;
              r.deviceIn = dev.link;
              dev.datum = work.data[count];
              work.datum = count + 1;
              return this.queue(dev);
            }
          }
          return this.wait();
        };
        q = new Packet(null, DEVICE_A, K_DEVICE);
        q = new Packet(q, DEVICE_A, K_DEVICE);
        q = new Packet(q, DEVICE_A, K_DEVICE);
        this.add(HANDLER_A, 2e3, q, true, handler, new HandlerRecord());
        q = new Packet(null, DEVICE_B, K_DEVICE);
        q = new Packet(q, DEVICE_B, K_DEVICE);
        q = new Packet(q, DEVICE_B, K_DEVICE);
        this.add(HANDLER_B, 3e3, q, true, handler, new HandlerRecord());
        const device = (packet, r) => {
          if (packet === null) {
            if (r.pending === null) return this.wait();
            const p = r.pending;
            r.pending = null;
            return this.queue(p);
          }
          r.pending = packet;
          return this.holdSelf();
        };
        this.add(DEVICE_A, 4e3, null, true, device, new DeviceRecord());
        this.add(DEVICE_B, 5e3, null, true, device, new DeviceRecord());
        this.schedule();
        return this.queued * 1e5 + this.holds;
      }
      add(id, priority, input, waiting, fn, record) {
        const t = new Task(this.list, id, priority, input, waiting, fn, record);
        this.list = t;
        this.table[id] = t;
      }
      schedule() {
        this.current = this.list;
        while (this.current !== null) {
          const t = this.current;
          if (t.held || !t.pending && t.waiting) this.current = t.link;
          else {
            this.currentId = t.id;
            this.current = this.run(t);
          }
        }
      }
      run(t) {
        let packet = null;
        if (t.pending && t.waiting) {
          packet = t.input;
          t.input = packet.link;
          t.pending = t.input !== null;
          t.waiting = false;
        }
        return t.fn(packet, t.record);
      }
      wait() {
        this.current.waiting = true;
        return this.current;
      }
      holdSelf() {
        this.holds++;
        this.current.held = true;
        return this.current.link;
      }
      release(id) {
        const t = this.table[id];
        if (t === null) return null;
        t.held = false;
        return t.priority > this.current.priority ? t : this.current;
      }
      queue(packet) {
        const t = this.table[packet.id];
        if (t === null) return null;
        this.queued++;
        packet.link = null;
        packet.id = this.currentId;
        if (t.input === null) {
          t.input = packet;
          t.pending = true;
          if (t.priority > this.current.priority) return t;
        } else t.input = append(packet, t.input);
        return this.current;
      }
      verifyResult(r) {
        return r === VERIFY;
      }
    };
    var VERIFY = 2324609297;
    exports.newInstance = () => new Richards();
  }
});

// entry.js
var newInstance = require_richards().newInstance;

const N_WARMUP = 1
const N_RUNS = 5
const INNER = 100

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
