// an-havlak.js: Are We Fast Yet's harness at 60 inner iterations, havlak.js of analogs in Are We Fast Yet's shape (local:.claude/worktrees/tools/lane/awfy),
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

// havlak.js
var require_havlak = __commonJS({
  "havlak.js"(exports) {
    "use strict";
    var { Benchmark } = require_benchmark();
    var Vec = class {
      constructor() {
        this.store = new Array(8).fill(null);
        this.n = 0;
      }
      at(i) {
        return this.store[i];
      }
      put(i, v) {
        this.store[i] = v;
      }
      append(v) {
        if (this.n === this.store.length) {
          const wider = new Array(this.n * 2).fill(null);
          for (let i = 0; i < this.n; i++) wider[i] = this.store[i];
          this.store = wider;
        }
        this.store[this.n++] = v;
      }
      each(fn) {
        for (let i = 0; i < this.n; i++) fn(this.store[i]);
      }
      has(v) {
        for (let i = 0; i < this.n; i++) if (this.store[i] === v) return true;
        return false;
      }
      add(v) {
        if (!this.has(v)) this.append(v);
      }
      shift() {
        const v = this.store[0];
        for (let i = 1; i < this.n; i++) this.store[i - 1] = this.store[i];
        this.n--;
        return v;
      }
    };
    var Block = class {
      constructor(name) {
        this.name = name;
        this.ins = new Vec();
        this.outs = new Vec();
      }
    };
    var Graph = class {
      constructor() {
        this.blocks = new Vec();
        this.start = null;
      }
      block(name) {
        while (this.blocks.n <= name) this.blocks.append(null);
        let b = this.blocks.at(name);
        if (b === null) {
          b = new Block(name);
          this.blocks.put(name, b);
          if (this.start === null) this.start = b;
        }
        return b;
      }
      edge(from, to) {
        const a = this.block(from), b = this.block(to);
        a.outs.append(b);
        b.ins.append(a);
      }
      // the shapes the graph is built of: a chain, a diamond, a loop of two diamonds
      straight(from, n) {
        for (let i = 0; i < n; i++) this.edge(from + i, from + i + 1);
        return from + n;
      }
      diamond(from) {
        this.edge(from, from + 1);
        this.edge(from, from + 2);
        this.edge(from + 1, from + 3);
        this.edge(from + 2, from + 3);
        return from + 3;
      }
      baseLoop(from) {
        const header = this.straight(from, 1), d1 = this.diamond(header), d2 = this.straight(d1, 1);
        const d3 = this.diamond(d2), footer = this.straight(d3, 1);
        this.edge(d2, d3);
        this.edge(d1, header);
        this.edge(footer, from);
        return this.straight(footer, 1);
      }
    };
    var Loop = class {
      constructor(header, reducible, counter) {
        this.header = header;
        this.reducible = reducible;
        this.counter = counter;
        this.parent = null;
        this.blocks = new Vec();
        this.children = new Vec();
        if (header !== null) this.blocks.add(header);
      }
      setParent(p) {
        this.parent = p;
        p.children.add(this);
      }
    };
    var Node = class {
      // a block in the depth-first numbering, and its set in the union-find
      constructor() {
        this.parent = this;
        this.block = null;
        this.loop = null;
        this.dfs = 0;
      }
      init(block, dfs) {
        this.parent = this;
        this.block = block;
        this.dfs = dfs;
        this.loop = null;
      }
      find() {
        const path = new Vec();
        let node = this;
        while (node !== node.parent) {
          if (node.parent !== node.parent.parent) path.append(node);
          node = node.parent;
        }
        path.each((n) => {
          n.parent = node.parent;
        });
        return node;
      }
      union(other) {
        this.parent = other;
      }
    };
    var UNVISITED = -1;
    var NONHEADER = 1;
    var REDUCIBLE = 2;
    var SELF = 3;
    var IRREDUCIBLE = 4;
    var DEAD = 5;
    var Finder = class {
      constructor(graph) {
        this.graph = graph;
        this.loops = new Vec();
        this.count = 0;
        this.nonBack = new Vec();
        this.back = new Vec();
        this.number = [];
        this.header = [];
        this.type = [];
        this.last = [];
        this.nodes = new Vec();
      }
      ancestor(w, v) {
        return w <= v && v <= this.last[w];
      }
      dfs(block, current) {
        this.nodes.at(current).init(block, current);
        this.number[block.name] = current;
        let last = current;
        const outs = block.outs;
        for (let i = 0; i < outs.n; i++) {
          const target = outs.at(i);
          if (this.number[target.name] === UNVISITED) last = this.dfs(target, last + 1);
        }
        this.last[current] = last;
        return last;
      }
      find() {
        const size = this.graph.blocks.n;
        for (let i = 0; i < size; i++) {
          this.nonBack.append(new Vec());
          this.back.append(new Vec());
          this.nodes.append(new Node());
          this.number[i] = UNVISITED;
          this.header[i] = 0;
          this.type[i] = NONHEADER;
          this.last[i] = 0;
        }
        this.dfs(this.graph.start, 0);
        for (let w = 0; w < size; w++) {
          const block = this.nodes.at(w).block;
          if (block === null) {
            this.type[w] = DEAD;
            continue;
          }
          block.ins.each((pred) => {
            const v = this.number[pred.name];
            if (v === UNVISITED) return;
            if (this.ancestor(w, v)) this.back.at(w).append(v);
            else this.nonBack.at(w).add(v);
          });
        }
        for (let w = size - 1; w >= 0; w--) {
          const block = this.nodes.at(w).block;
          if (block === null) continue;
          const pool = new Vec(), work = new Vec();
          this.back.at(w).each((v) => {
            if (v !== w) pool.append(this.nodes.at(v).find());
            else this.type[w] = SELF;
          });
          pool.each((n) => work.append(n));
          if (pool.n !== 0) this.type[w] = REDUCIBLE;
          while (work.n !== 0) {
            const x = work.shift();
            this.nonBack.at(x.dfs).each((v) => {
              const y = this.nodes.at(v).find();
              if (!this.ancestor(w, y.dfs)) {
                this.type[w] = IRREDUCIBLE;
                this.nonBack.at(w).add(y.dfs);
              } else if (y.dfs !== w && !pool.has(y)) {
                work.append(y);
                pool.append(y);
              }
            });
          }
          if (pool.n > 0 || this.type[w] === SELF) {
            const loop = new Loop(block, this.type[w] !== IRREDUCIBLE, this.count++);
            this.loops.append(loop);
            this.nodes.at(w).loop = loop;
            pool.each((n) => {
              this.header[n.dfs] = w;
              n.union(this.nodes.at(w));
              if (n.loop !== null) n.loop.setParent(loop);
              else loop.blocks.add(n.block);
            });
          }
        }
        return this.loops.n;
      }
    };
    var Havlak = class extends Benchmark {
      benchmark() {
        const g = new Graph();
        g.block(0);
        g.straight(0, 2);
        let n = 2;
        for (let outer = 0; outer < 10; outer++) {
          g.edge(2, n + 1);
          n++;
          for (let mid = 0; mid < 4; mid++) {
            const top = n;
            n = g.straight(n, 1);
            for (let inner = 0; inner < 5; inner++) n = g.baseLoop(n);
            const bottom = g.straight(n, 1);
            g.edge(n, top);
            n = bottom;
          }
          g.edge(n, 1);
        }
        const f = new Finder(g);
        const loops = f.find();
        let nested = 0;
        f.loops.each((l) => {
          if (l.parent !== null) nested++;
        });
        return loops * 1e3 + nested;
      }
      verifyResult(r) {
        return r === VERIFY;
      }
    };
    var VERIFY = 441440;
    exports.newInstance = () => new Havlak();
  }
});

// entry.js
var newInstance = require_havlak().newInstance;

const N_WARMUP = 1
const N_RUNS = 5
const INNER = 60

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
