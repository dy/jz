<a href="https://jz.js.org/"><img src="jz.svg" alt="JZ logo" width="120"/></a>

![stability](https://img.shields.io/badge/stability-stable-black) [![npm](https://img.shields.io/npm/v/jz?color=black)](https://www.npmjs.com/package/jz) [![test](https://github.com/dy/jz/actions/workflows/test.yml/badge.svg)](https://github.com/dy/jz/actions/workflows/test.yml) [![bench](https://github.com/dy/jz/actions/workflows/bench.yml/badge.svg)](https://github.com/dy/jz/actions/workflows/bench.yml)

**JZ** (_javascript zero_) compiles JavaScript to fast, minimal WASM.

**[site](https://jz.js.org/)**  /  **[guide](https://jz.js.org/guide/)**  /  **[try it](https://jz.js.org/repl/)**  /  **[examples](https://jz.js.org/examples/)**  /  **[benchmarks](https://jz.js.org/bench/)**

| Good for | Not for |
|---|---|
| DSP, audio, synthesis | UI, DOM, frontend state |
| Images, video, pixels | Network, hot I/O, serving HTTP |
| Simulation, physics, games | Dynamic object models and monkey-patching |
| Parsers, codecs, compression | Allocation-heavy, long-lived object graphs |
| Scientific, numeric, edge ML | Security-sensitive cryptography and arbitrary-precision integers |
| Hashing, checksums, RNG | Tiny calls where the JS/WASM boundary dominates |

<sup>Used by: [color-space](https://github.com/colorjs/color-space), [audiojs](https://github.com/audiojs/)</sup>

## Usage

```sh
npm install jz
```

```js
import jz from 'jz'
const { exports } = jz`export const square = x => x * x`
exports.square(7) // 49
```

<details>
<summary><strong>Options</strong></summary><br>

`jz(source, opts)` compiles and instantiates; `compile(source, opts)` returns the wasm bytes. Every field is typed in [index.d.ts](index.d.ts); an unknown one throws.

| Option | Use |
|---|---|
| `modules` | Sources for static imports: `{ './dep.js': source }`. The CLI reads them from disk. |
| `imports` | Host modules for `import { fn } from "mod"`: functions, constants, or a namespace such as `Math`. |
| `define` | Compile-time constants: `{ DEBUG: false, N: 1024 }`. |
| `host` | `'js'` (default) or `'wasi'` for standalone runtimes. |
| `memory` | Initial 64 KiB pages, a memory shared between modules, or `{ initial, maximum, shared, import, fixed }`. |
| `optimize` | `true` (default), `'speed'`, `'size'`, `false`, or `{ level }` with switches such as `simd: false`. |
| `randomSeed` | Number for a reproducible `Math.random`. |
| `names` | Emit the wasm name section for profilers. |
| `sourceMap` | Unoptimized debug build with a source map. |
| `wat` | `compile` only: return WAT text. |
| `warnings` | Callback for advisories: dynamic fallbacks, heap growth. |
| `why` | With `warnings`: also each loop and arena the optimizer declined. |
</details>

## CLI

```sh
npm install -g jz

jz kernel.js                # → kernel.wasm
jz kernel.js --wat          # → kernel.wat
jz kernel.js -o out.wasm    # custom output, - for stdout
jz kernel.js -O3            # fastest code; -Os smallest; -O0 none
jz kernel.js --host wasi    # standalone WASI module
jz kernel.js --why          # what the optimizer declined, and why
jz kernel.js --source-map   # debug build + kernel.wasm.map
jz --help                   # all options
```

## Examples

<table>
<tr>
<td width="33%"><a href="https://jz.js.org/examples/chladni/"><img src="examples/thumbs/chladni.webp" width="100%" alt="Chladni plate"></a><br><b>chladni</b></td>
<td width="33%"><a href="https://jz.js.org/examples/dwa/"><img src="examples/thumbs/dwa.webp" width="100%" alt="Dynamic Window Approach"></a><br><b>robot motion</b></td>
<td width="33%"><a href="https://jz.js.org/examples/hydrogen/"><img src="examples/thumbs/hydrogen.webp" width="100%" alt="Hydrogen orbital"></a><br><b>hydrogen</b></td>
</tr>
</table>

See [all examples](https://jz.js.org/examples/).

## Memory

No garbage collector. A call's temporaries go when it returns, replaced state is compacted as it piles up, and `memory.reset()` returns the module to its start.

| Program | Memory it holds |
|---|---|
| Reads and writes preallocated typed arrays | its buffers |
| Makes temporaries in a call or a loop | one call's or iteration's worth |
| Replaces state call after call | the live state, at most twice over plus a page |
| Grows a value in a loop | the value, at most twice over plus 16 MB |
| Keeps a large structure beside churn | the structure, plus churn up to twice its size |

This is `'speed'` under a JS host. `'size'`, WASI and shared memory compact less or not at all: see [the rules](docs/reference.md#memory).

## FAQ

<details>
<summary><strong>What is not supported?</strong></summary>

`eval`, `Function`, `with`, `Proxy`, `Intl`, `Temporal`, Node modules other than `buffer`, `import()` of a computed path, top-level `await` of anything but `import('./x.js')`, and some builtins as values (`xs.map(parseInt)`). The DOM and Web APIs are the host's, reached as globals.

The rest of modern JavaScript compiles: classes, generators, async/await, destructuring, BigInt, typed arrays, Map/Set, RegExp, Date, JSON, timers, Web codecs, `Buffer`. [Full list](docs/reference.md#not-supported).

</details>

<details>
<summary><strong>What differs from JS?</strong></summary>

- Case conversion is ASCII, dates are UTC.
- `Object.freeze` does nothing, arrays have no holes, `WeakMap` and `WeakRef` hold strongly.
- Exported functions convert numeric parameters: `add(1, '2')` is 3.
- `Math` functions can differ from V8's in the last digits, and so can float sums at `'speed'`.
- Bitwise operands past 2^63 read as -1 or 0.

[Every difference, with its limits](docs/reference.md#differences-from-javascript).

</details>

<details>
<summary><strong>Why no type annotations?</strong></summary>

Ordinary code already carries the evidence: `let x = 0.5`, `Float32Array`, an array index, a loop counter. JZ infers types from it instead of turning the file into another language. Ambiguous values take a slower dynamic path, and `--why` shows where.

</details>

<details>
<summary><strong>How do values cross the boundary?</strong></summary>

Numbers pass directly. Strings, arrays and typed arrays are copied, plain objects pass by reference, and returned functions and exported classes work from the host. For a hot loop, allocate the buffer in the module once, `memory.Float64Array(n)`, and pass that: nothing is copied. [Exact rules](docs/reference.md#host-boundary).

```js
const { exports } = jz`
  export const greet = s => s.length
  export const point = (x, y) => ({ x, y })
  export const rgb = c => [c, c * 0.5, c * 0.2]
  export const counter = () => { let n = 0; return { next: () => ++n } }
`
exports.greet('hello')   // 5
exports.point(3, 4)      // { x: 3, y: 4 }
exports.rgb(100)         // [100, 50, 20]
const c = exports.counter()
c.next(); c.next()       // 2
```

</details>

<details>
<summary><strong>Can I call host functions?</strong></summary>

Pass them in `imports`, or interpolate them: a tagged template inlines values and functions at compile time.

```js
jz('import { log } from "host"; export const f = x => { log(x); return x }',
   { imports: { host: { log: console.log } } })

const scale = x => x * 10
jz`export const f = n => ${scale}(n) + ${[10, 20, 30]}[1]`   // f(2) → 40
```

</details>

<details>
<summary><strong>What do I ship?</strong></summary>

The `.wasm` and `jz/interop`, a 28 KB gzipped loader, from the jz version that compiled it. The compiler stays in the build.

```js
import { instantiate } from 'jz/interop'
const wasm = await fetch('square.wasm').then(r => r.arrayBuffer())
instantiate(wasm).exports.square(7) // 49
```

</details>

<details>
<summary><strong>Can it run without JavaScript?</strong></summary>

Yes. `jz kernel.js --host wasi` makes a WASI command: `wasmtime kernel.wasm` runs it. The same program also builds as a [native executable](scripts/native/README.md).

There are no sockets: a server reads stdin and writes stdout, [a process per connection](scripts/native/README.md#a-server).

</details>

<details>
<summary><strong>Can I use npm packages and ES modules?</strong></summary>

Yes, when their source fits the language. Imports bundle into one module at compile time: the CLI reads them from disk, the API takes them in `modules`. Circular imports fail.

```js
jz('import { add } from "./math.js"; export const f = (a, b) => add(a, b)',
   { modules: { './math.js': 'export const add = (a, b) => a + b' } })
```

</details>

<details>
<summary><strong>Is it fast? How small?</strong></summary>

By geomean, <!-- fig:v8-speed -->2.69×<!-- /fig --> V8's speed and <!-- fig:as-speed -->3.14×<!-- /fig --> AssemblyScript's. Every number, and every loss, is on the [bench page](https://jz.js.org/bench/). JZ sees the whole program ahead of time: inferred types, fixed layouts, direct calls, SIMD loops, no garbage collector.

Nothing ships that the program does not reach. Built for size, output is <!-- fig:as-size-geomean -->0.80×<!-- /fig --> AssemblyScript's over the <!-- fig:as-size-cases -->57<!-- /fig --> cases both compile, with JavaScript's bounds checks kept.

</details>

<details>
<summary><strong>How do I inspect or debug the output?</strong></summary>

`--wat` prints the WAT: `v128` confirms SIMD, `__dyn_get` and `__ext_call` are dynamic fallbacks. `--why` names what kept each loop scalar, most often a float counter, a plain array or a loop-carried dependency. A rejected program names the construct, its line and column.

</details>

<details>
<summary><strong>How does JZ compare with Porffor, AssemblyScript, scriptc etc.?</strong></summary>

- **[AssemblyScript](https://github.com/AssemblyScript/assemblyscript)** is a TypeScript dialect with WASM types. JZ's source is plain JavaScript that runs unchanged in any engine.
- **[Porffor](https://github.com/CanadaHonk/porffor)**, **[scriptc](https://github.com/vercel-labs/scriptc)** and **[Static Hermes](https://github.com/facebook/hermes)** compile JS ahead of time to native code first, **[js2wasm](https://github.com/loopdive/js2)** to WasmGC. JZ targets plain WASM and kernel speed.
- **[Javy](https://github.com/bytecodealliance/javy)** and **[ComponentizeJS](https://github.com/bytecodealliance/ComponentizeJS)** accept more JavaScript by shipping an engine inside the WASM.
- **Rust, C, Zig and Go** compiled to WASM trail JZ by geomean on our corpus: the first three about 2×, Go over 4×.

The [benchmarks](bench/README.md#targets) describe and measure these and the rest.

</details>

<details>
<summary><strong>Is JZ production-ready?</strong></summary>

Since 1.0 the API, options and CLI flags change only in a major version; the raw wasm ABI may change in any. Pin the major and re-test upgrades. CI runs the core suite, selected test262 tests, the benchmark gate and a self-compile.

If you drop JZ, the source is still JavaScript.

</details>

<p align="center">
  <a href="LICENSE">MIT</a>, <a href="https://github.com/krishnized/license/">ॐ</a>
</p>
