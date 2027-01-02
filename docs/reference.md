# Reference

The exact rules behind the [README](../README.md).

[Options](#options), [not supported](#not-supported), [differences from JavaScript](#differences-from-javascript), [host boundary](#host-boundary), [memory](#memory), [WASI](#wasi)

## Options

`jz(source, opts)` compiles and instantiates. `compile(source, opts)` returns the wasm, and
`instantiate(wasm, { imports, memory, wasi })` runs it, also from `jz/interop` without the compiler:
`memory` is the memory of a module compiled to import one (`jz()` makes it from the descriptor),
`wasi: { write, read, exit }` the stdio and the `process.exit` of a `host: 'wasi'` module in a JS host. An import or a memory the
module needs and the call does not give is a TypeError naming it.
These are all the options: any other key throws a `TypeError` naming it.

| Option | Use |
|---|---|
| `modules` | Sources for static imports, `{ './dep.js': source }`, each winning over a built-in module of its name (`math`, `string`). The CLI reads them from disk. |
| `imports` | Host modules for `import { fn } from "mod"`: functions, constants, or a whole namespace such as `Math`. |
| `define` | Compile-time constants injected as bindings, `{ DEBUG: false, N: 1024 }`: each key an identifier, each value a number, boolean, string, null, undefined, or an array or plain object of them. |
| `host` | `'js'` (default) or `'wasi'` for standalone runtimes. |
| `memory` | Initial pages, a `WebAssembly.Memory` or `jz.memory()` shared between modules, or `{ initial, maximum, shared, import, fixed }`: `initial` and `maximum` in 64 KiB pages, `shared` for a threads memory, `import` to take `env.memory` from the host, `fixed: ['process']` to require named Wasm exports to use fixed storage. |
| `optimize` | `true` (default), `'speed'`, `'size'`, `false`, or `{ level, simd, relaxedSimd, relaxedFloat, tailCall, exceptions, alloc, compact, rationalConst }`: `level` takes the same four values; `simd: false`, `relaxedSimd: false` and `tailCall: false` for engines without SIMD, relaxed SIMD or tail calls; `relaxedFloat`, on at `'speed'` alone, lets float results differ from JavaScript's in their last bits ([below](#differences-from-javascript)); the default is the speed build with JavaScript's float results and no relaxed SIMD; `exceptions: false` traps on a throw in a module that catches nothing; `alloc: false` is the raw standalone ABI, no allocator exports; `compact: false` keeps what a call replaced until `memory.reset()` ([Memory](#memory)); `rationalConst` folds constant arithmetic in exact rationals, rounding once, and follows `relaxedFloat` unless set. |
| `randomSeed` | Number for a reproducible `Math.random`. |
| `names` | Emit the wasm name section for profilers and debuggers. |
| `sourceMap` | Debug build with statement locations and function names: `true` embeds the map; `{ source, url }` names the entry and an external map URL. The returned bytes also expose `.sourceMap`. Requires `optimize` absent or off (`false`, `{ level: false }`). |
| `wat` | `compile` only: return WAT text instead of bytes, without the bytes' branch hints. |
| `warnings` | Callback for advisories (dynamic fallbacks, heap growth), each `{ code, message, file, line, column, fn }` in the program's own source and names; `file` is absent for the entry source, the position for an advisory about the whole program. |
| `why` | With `warnings`: also report each loop the vectorizer and each arena the rewind declined. |

A large program is compiled over the machine's cores, up to 8 threads, to the same bytes;
`JZ_THREADS=0` keeps it to one.

## Not supported

- **Runtime code:** `eval`, `Function`, `with`.
- **Reflection:** `Proxy`, the `name` of a function no class makes, and a function's source text.
- **Module dynamics:** top-level `await` other than `await import('./x.js')`, and `import()` of a specifier computed at run time. A literal `import('./x.js')` bundles `x.js`, which evaluates at the first `import()` unless a static import loaded it.
- **Platform:** Node modules other than `buffer`, `Intl`, `Temporal`. Web APIs (streams, `Response`, the DOM) are the host's, reached as host globals under the JS host.
- **Builtins as values:** `f(Math)`, `[Map]`, `xs.map(parseInt)`. `typeof Math` answers; members (`xs.map(Math.sqrt)`), `Number`, `Boolean` and the typed-array constructors are values.

## Differences from JavaScript

Outside this list, a program that compiles keeps JavaScript's values, exceptions and evaluation order at every optimization level.

- **Memory is freed by scope.** A call releases on return what it allocated and did not store into something older than itself; what it keeps stays, replaced state is reclaimed each time kept memory doubles, and what the host holds pins the heap below it ([Memory](#memory)). `WeakMap`, `WeakSet` and `WeakRef` hold strongly.
- **Arrays a function computes with hold numbers.** An exported function that does arithmetic on the elements of an array argument, and also hands one on as it is (returns it, compares it with another, copies it into an array it returns), takes numbers there: a plain array with an element that is none (a numeric string, a hole, `null`) throws a TypeError naming the argument and the element, where JavaScript would carry it through, and so does an object that is no array (one keyed by numbers). Where every use of an element converts it, a numeric string is converted as JavaScript converts it; where the function asks what an element is (`typeof`, a test against a string), or only moves elements, it takes what it is handed.
- **In-place array arguments.** An exported function that stores into an array argument and reads it back, at its own parameter or through another the same array is passed to, takes a Float64Array, a Float32Array or an Array there, which round as JS rounds them; another kind throws a TypeError.
- **A plain array at a numeric parameter grows only where the call holds the stores.** An exported function's array of numbers is typed storage of the argument's length. Where the function only writes the array, under a count or another array's length it is given, or a fixed count (`for (let i = 0; i < n; i++) out[i] = …`), a plain array comes back grown as JavaScript grows it. A store past the end by any other index (`out[i * 2]`, a cursor), or into an array the function also reads or asks the length of, is dropped, as a typed array drops it, where JavaScript grows the array: pass an array long enough.
- **Float results at `'speed'`.** At `'speed'`, where `relaxedFloat` is on, a loop's float sum or product may add in lanes and accumulators, in another order: a sum of n terms can differ from JavaScript's by up to n·2⁻⁵² of the terms' total magnitude and a product of n factors by n·2⁻⁵² of its own, a zero's sign included, and by more where one order overflows or underflows and the other does not. Arithmetic over Float32Array elements may round to single precision at each step, and the minimum or maximum of +0 and −0 may take either sign. The other levels, and `{ level: 'speed', relaxedFloat: false }`, keep JavaScript's results.
- **Constant arithmetic.** At `'speed'`, compile-time `+ - * /` chains use exact rationals and round once: `0.1 + 0.2 - 0.3` becomes `2.7755575615628914e-17`. Set `optimize: { rationalConst: false }` for JavaScript's per-operation rounding there, or `true` for the rationals at any level.
- **Bitwise operands under 2^63.** `|`, `&`, `^`, `~`, the shifts and `Math.imul` convert an operand of magnitude under 2^63 as JS does. A larger one reads as -1, or as 0 when negative, where JS takes it modulo 2^32: `1e300 | 0` is -1. A store to an integer typed array converts exactly at any magnitude.
- **Math within 50 ulp of V8.** Measured against V8's results: `sin` and `cos` 1 ulp, `tan` 3 (0.9 and 2.4 from the true value), `asin`, `acos` 1, `atan`, `atan2` 10, exponentials, logarithms, hyperbolics and `hypot` 5, `pow` 11, a constant `** 2.4`-style exponent 40; `sqrt` and `cbrt` agree, and `log2` of a power of two and `log10` of a power of ten to 10^22 are the exponent exactly. A test comparing them bit for bit needs a tolerance. `x ** 0.5` is a square root, so `(-Infinity) ** 0.5` is NaN.
- **A number's text past 19 digits.** `Number`, `parseFloat` and `JSON.parse` read a decimal of up to 19 significant digits as the nearest double, as JS does, and a longer one as its first 19 rounded by the 20th: within one ulp of it. `parseInt`, and `Number` of a `0x`, `0o` or `0b` string, are exact to 64 bits at every radix and past them at a power of two; past 64 bits another radix is rounded at each digit (22 ulp off at most over 260 digits, measured).
- **BigInt is 64-bit until the program shows a larger one.** A program with a literal, a constant shift or a power past 64 bits (`1n << 255n`, `2n ** 128n`) computes every BigInt at any size; one with none of these wraps at 64 bits. The host hands a BigInt over as an argument, to a program that uses them; one inside an array or an object it hands over is refused. A program of BigInts past 64 bits reads and writes 64-bit words through a `DataView`: `BigInt64Array` and `BigUint64Array` are a compile error there. In the others `BigInt64Array` and `BigUint64Array` share one representation: a value of either passes `instanceof` for both, and `.constructor` of either reads undefined. In them a shift by 64 places or more gives 0, and an element of a `BigUint64Array` past 2^63 reads negative.
- **`Buffer` is Node's, compiled in.** Its methods, encodings and errors answer as Node's do. Each buffer has an `ArrayBuffer` of its own, where Node's small ones share a pool; `allocUnsafe` gives zeroes; a BigInt write takes its 64 bits and refuses none; `transcode`, `Blob` and `File` are unsupported. A host's `Buffer` goes in as any typed array does, and the module's comes out as a `Buffer` where the host has one.
- **No holes.** `[1, , 3]` and a write past the end fill the gap with `undefined` elements: `1 in a`, `Object.keys` and `forEach` see them.
- **32-bit element indices.** An array holds up to 2²⁹−1024 elements, eight bytes each in wasm32's memory: a longer length, from `new Array(n)`, `a.length = n` or a store past it, throws the RangeError of an allocation, where JavaScript makes a sparse array. A store under a number that is not an index (`a[1.5] = v`, `a[-1] = v`) is dropped, where JavaScript gives the array a named property.
- **Syntax.** A source with an import or an export is a module, strict code as in JavaScript; any other is a script. Refused though valid: import attributes (`with { type: 'json' }`), HTML-like comments, a function as an `if`'s whole branch, `undefined`, `NaN` and `Infinity` assigned to or bound otherwise than as a parameter.
- **Regexes compile at build time.** `new RegExp(text)` of a text only the run knows is read and matched by the module itself, more slowly than a literal. `\p{…}`, the `d` flag, the set operations of `v` and one name on groups of two alternatives are unsupported.
- **ASCII case, UTC dates.** No locale or timezone tables: case conversion is ASCII, `normalize` returns its input, Date getters use UTC.
- **Fixed shapes.** Object fields are slots resolved at compile time; `Object.freeze` does nothing and errors carry `name` and `message` only.
- **Properties on builtin values.** One stored on an array, a function, a Map, a Set or a typed array reads back by its name. `Object.keys` and `for…in` of a function are refused, and `JSON.stringify` leaves out what is stored on a Map, a Set or a typed array.
- **Properties are writable and configurable.** `Object.defineProperty` ignores `writable` and `configurable`, and follows `enumerable` only in a program whose prototypes are values (below). `Object.getOwnPropertyDescriptor` reports the flags it does not keep as true, and a property whose value is `undefined` as absent.
- **Prototypes are resolved at compile time where they can be.** Classes, their inheritance and what a statement beside one stores or defines on its prototype become layouts and direct calls, and `Object.create(obj)` copies `obj`. A program that asks for more (a class made in a function, a base a variable holds, `new` of a held function, `Object.setPrototypeOf`, a prototype read as a value, `Reflect`) is compiled with prototypes as objects and looked up as it runs, which is slower and several times larger (the advisory `open-model` names what asked); the differences marked *resolved* below do not hold there.
- **A function that captures nothing that varies is one value.** An arrow or function expression whose body reads nothing of the functions around it, or only values the compiler folds to constants there, is the same function each time it is evaluated: `const mk = () => () => 7; mk() === mk()` is `true`, `mk(1) === mk(1)` may be for `const mk = x => () => x`, and a property stored on one is read on the other. One that captures a value that varies (`mk(n) === mk(n)`, a loop's `() => i`) is a new function each time.
- **`arguments` is an array.** In a `function` it is the array of the call's arguments: `Array.isArray(arguments)` is true.
- **Class methods stay bound** (*resolved*). An extracted class method retains its instance. Object-literal methods use the call receiver. A static method, getter or setter that reads `this` is, in each class deriving it, the derived class's own, bound to it where the class is defined: `hasOwnProperty` finds it there, and it is another function than the base's. Statics a class reads through a base an expression names (`extends mixin(A)`) run with that base as `this`.
- **Builtins keep their members.** A store over one (`Object.keys = f`, `Math.random = () => 0.5`) throws where it runs, and `delete Math.max` is refused: jz calls its own wherever a builtin's member is named. A polyfill that asks first (`if (!Object.groupBy) …`, `Object.groupBy ||= f`) stores nothing.
- **A builtin's method is called, not held.** `xs.slice(1)`, `xs.slice?.(1)`, `xs.slice && xs.slice(1)`, `typeof xs.slice` and `'slice' in xs` answer as in JavaScript, and `Array.prototype.slice.call(ys, 1)` runs one on another receiver. Read off a value to be kept (`const f = xs.slice`, `xs.slice || g`), the method is `undefined`. A name only the run knows finds what the object itself holds: `k in xs` is false for `k` of `'slice'`.
- **`new` of an untraced callee** (*resolved*). `new` of an arrow, a method, an async function, a generator or a builtin function throws a TypeError where the callee is written in place, or is a name, a class's or a literal object's member, an alias or a `bind` of one the module never reassigns. A callee value reached another way (a parameter, a function's result, a getter's value) is called instead.
- **Numeric export parameters.** A parameter an exported function never uses as a string is compiled as a number and converted at the boundary: `export let add = (a, b) => a + b` gives `add(1, '2')` as 3, where JavaScript concatenates. A use as a string counts through a copy, a call and a sum: `(s) => (s + s).slice(1)` takes a string. One the function only reads at keys it computes (`o[ks[i]]`) is an array of numbers: an object there reads as an empty one.
- **Host globals bind at instantiation.** A global the program names without declaring it is the host's value when the module is instantiated: one the host defines or replaces later is not seen. `globalThis.Name` reads it as it stands.
- **Kept collection iterators are snapshots.** An iterator held as a value (`const it = m.values()`), and a for…of over a Set or a Map whose entries the body keeps or captures (`out.push(entry)`, a closure over the element), see the entries as they stood when the walk began. A for…of that reads its entries in place, over the collection or its `keys()`, `values()` or `entries()`, and `forEach` see deletes and additions as JS does.
- **Host iterators stay open.** A for-of over a host iterable that leaves early (`break`, `return`, a throw) does not call the iterator's `return()`, unless the program makes iterators of its own.
- **Exported classes dispatch on the instance.** A method taken from an exported class and called on an instance whose class overrides it (`Base.prototype.m.call(derived)`) throws a TypeError, and a host class extending an exported one constructs the exported class's instance.
- **Host methods named like builtins.** A host object the host passes in runs its own method of any name, a string's or an array's included. Where that builtin returns a number, a boolean or a string (`charCodeAt`, `includes`, `toUpperCase`), the call converts the host method's result to that type: an `o.charCodeAt(1)` that returns `'7'` gives 7.

## Host boundary

Numbers pass directly. Strings, arrays and typed arrays are copied in (one
array passed to two parameters is one copy) and decoded on the way out; numeric writes to an array argument are copied back
after the call at the length the function left it, its non-numeric elements are
not. Two views that overlap in one buffer (`f(a.subarray(1), a)`) would be two
copies, which a write through one does not reach in the other: where the
function writes either, the call throws a `TypeError` that names the arguments;
pass a copy (`.slice()`) of the one it reads, or one array and an offset. A typed array keeps its element kind: a Float32Array block runs as one. An array a function
computes with crosses as numbers (a typed array, or a plain array of numbers, each element
checked where a conversion would not be JavaScript's own). The copies
are released after the call unless the function keeps them. A function of numbers
and arrays of numbers that keeps none of them (a block kernel: `process(input, output,
gain)`) allocates nothing for a call: each array, a Float64Array, a Float32Array or a
plain array, is copied into a buffer the host holds for its parameter, and back where
the function writes it. A plain array the function only writes comes back grown where
it wrote past the end, as JavaScript grows it (`fill([], 4)` with four elements); a typed
array never grows. A plain object
passes by reference: the module reads, writes, lists and serializes it through
the host, so the caller sees its changes; a typed array the module stores on it
is a view of the module's memory, read back as the same array (the host's view
detaches if the memory grows). A JZ buffer (`memory.Float64Array(n)`,
`memory.Float32Array(n)`) is the storage itself, so hand hot loops one of those
instead of copying per call. A function the module returns, or stores on a host
object, reaches the host as a function that calls back into it. A typed array
the module hands a host object's method arrives as a copy the host may keep (a
stream queues it); what the host writes into it during the call is copied back.

A class the program exports is a class on the host: `new mod.C(…)` runs its
constructor in the module and returns the instance, whose fields read and
write the instance as it stands and whose methods, getters and setters run in
the module; handed back to the module it is the instance itself, and the
host's console prints it by its fields. An instance of a class deriving from it
that the program does not export reaches the host with its own overrides.
The class's static fields read and write the class, and its static methods,
getters and setters run in the module, those it inherits from its base included.
A property the program stores on an instance outside its fields reads, lists
and writes as it stands too; one the host adds stays on the host's object.

An export that is not a function reads as the binding's current value, as an
ES module's live binding does: `export let n` reads what the module last
assigned to it, and the host cannot assign it (strict code throws a
TypeError). The value crosses as a function's result does: an object or an
array is a fresh copy at each read, a typed array a view.

Under the JS host a name no declaration of the program binds is the host's
global: `new Response(text)`, `x instanceof WritableStream` and
`typeof WebSocket` ask the host, and reading a global the host lacks throws the
ReferenceError JavaScript throws. So do `new C()` and `x instanceof C` of a
constructor a variable or parameter holds (a class of the program answers for
its own instances, a generator function for its objects, though two that one
expression makes answer for each other's), `typeof` of a host
function (`'function'`) and a for-of
over a host iterable, which takes its iterator's values one per step. A member
of `console`, `crypto`, `navigator` or `performance` that JZ does not
implement (`crypto.subtle`) is the host's, and `console.log` hands each
argument to the host's console as the value it is. The `warnings` callback names
each such global; without a JS host it stays an error.

A host function is called with the arguments the source writes, no more, and is a function like any other: `xs.forEach(log)`, `const g = log`, `log(...args)`, `export { log }`, `import * as host from "host"`. It may call the module's exports while it runs.

## Memory

A heap module owns its linear memory and allocates by moving a pointer: no
free list, no collector thread, no finalizers. Three rules say when memory
comes back.

1. **A call's temporaries go at its return.** What a call allocated and did
   not store into something older than itself (a module binding, state an
   earlier call made, an argument) is gone when it returns: closures, objects
   and growing buffers included. A loop whose iterations keep nothing does
   the same per iteration. This costs one pointer restore.
2. **Kept state is compacted.** What a call stores into module state stays.
   State replaced later (`state = { ...state, x }`, `buf = new
   Float64Array(n)` each block, `log = log + line`) leaves the replaced value
   behind until a compaction: as the outermost call returns (the heap is
   measured every sixteenth), once the kept memory holds twice what the last
   compaction walked and a page besides, live values slide down over dead
   ones and every pointer is rewritten.
   Within a call, a loop that keeps what it allocates compacts the same way
   from the function's locals, once the memory above the loop's entry holds
   twice what the last compaction walked and 16 MB besides. A compaction
   walks everything the module reaches, at about a gigabyte a second on a
   laptop, and comes no more often than once per twice that much allocation,
   except as the heap nears its cap (`memory: { maximum }` in pages, else the
   4 GB address space): then it comes once per eighth of the walk, so a
   program whose live data is a large share of the cap keeps running where
   it would otherwise fail to grow.
   A `host: 'wasi'` module compacts in its loops the same way. The compaction
   at a call's return is the JS host's to ask for: a WASI runtime that calls
   a module's exports with no JS around it asks for none, and state replaced
   call after call stays.
3. **Nothing the host holds moves.** The host's own allocations
   (`memory.Array` and the other constructors) and every value a call handed
   it (a closure, a typed array's view, an argument of a host import) pin the
   heap below them. Make those before the state that churns; drop them to
   let the memory go. `memory.reset()` returns the module to its start.

What a program holds, at `optimize: 'speed'`:

| program | memory held |
|---|---|
| a kernel reading and writing preallocated typed arrays | its buffers; it allocates nothing and never compacts |
| temporaries in a call or a loop iteration | what one call or iteration allocates, freed at its end |
| state replaced call after call | live state, at most twice over plus a page between compactions |
| a loop carrying a growing value | the live value, at most twice over plus 16 MB |
| a large kept structure beside churn | the structure, plus churn up to twice its size between compactions |
| any program under `memory: { maximum }` | within the cap while the live data leaves an eighth of it and 64 MB free |

A real-time callback follows the first row: allocate buffers once at module
level, write into them, return numbers or views of them. A plain JS typed
array passed to an export is copied in, and its numeric writes back out, on
every call. For a kernel called repeatedly, allocate its buffer in the
module's memory once (`const buf = memory.Float32Array(n)`) and pass that
handle: nothing is copied, and `memory.read(buf)` is a view of the same bytes
to fill and read (take it again after the memory grows). `optimize: {
compact: false }` turns compaction off, as `optimize: 'size'` does
(`{ level: 'size', compact: true }` keeps it); imported or shared memory never
compacts. `memory.used` reads what the module keeps.

A value the call returns is the caller's: the host takes a copy of a string, an
array, an object or a collection, and the call's memory goes; a typed array
is a view of the module's memory, and a call that returns one it made keeps
what it allocated (`heap-return` in `warnings`). A call that does keep a value keeps what the value reaches
and whatever it allocated before it: the heap goes back to the end of the
highest block kept, so state made first and temporaries after it cost the
state alone.

For owned memory, reset returns the module to its state after instantiation and invalidates every
earlier pointer: a binding, an array, a collection and an object the module
made as it started read as they started (an object's field that holds a number
keeps it). Imported/shared memory resets the entire arena; instantiate the module
again before calling it. `memory.used` reads the bytes above the reset mark, so a host can see a call
that keeps memory; `warnings` names each export that keeps memory on
every call and why at compile time (`heap-per-call`).

Memory that cannot grow, past `memory: { maximum }`, the 4 GiB of wasm32 or
the engine's limit, throws the RangeError of an allocation, which the program
can catch; after a `memory.reset()` the module runs again.

Host Number values remain numbers, including NaNs with custom payloads (one
whose bits spell the undefined or null box enters as the canonical NaN). Pass
allocated memory by its bigint handle from `memory.Array`, `memory.Float64Array`
or the other constructors. A handle crosses as its BigInt, and nothing reads a
Number's payload as one, `memory.read` included. A BigInt that names nothing in
the memory is a value; `memory.BigInt(v)` hands one over whatever its 64 bits
spell. An export's Number result reads as a Number whatever its payload; one that
may be undefined or null, and a void export's undefined, read as those on every
engine.

### Fixed memory

For DSP, `memory: { fixed: ['process'] }` checks the final Wasm call graph:
the selected exports and their typed variants must run without heap allocation,
memory growth, host calls, recursion or reachability tracing. Initialization
can allocate persistent state. An export whose memory behavior cannot be proved
is a compile error with the failing call path.

```js
const { instance, memory } = jz(`
  export function process(a) {
    const tmp = new Float32Array(128)
    for (let i = 0; i < 128; i++) tmp[i] = a[i] * 0.5
    for (let i = 0; i < 128; i++) a[i] = tmp[127 - i]
  }
`, { memory: { fixed: ['process'] } })

const input = memory.Float64Array(new Float64Array(128)) // prepare once
instance.exports.process(input) // borrowed storage through the raw Wasm ABI
```

The compiler places eligible local typed arrays in the selected functions and
their named helpers in reusable scratch storage,
clears them at each construction, and shares equal-layout slots across disjoint
lifetimes. It currently handles constant sizes up to 64 KiB per array with
numeric indexed accesses and length reads; escaping buffers retain their normal
allocation and cannot pass the fixed-memory check. Storage belongs to one
instance, so imported and shared memories are rejected.

In module-owned memory, optimized builds (the default level and `'speed'`) place
such arrays in any function, without a check: where nothing between an array's
construction and its last use can enter the function again (a host import, a
closure value, a callback, a suspension), the array is static storage, and a
helper every call hands it to reads it at that address. Any other array stays a
heap allocation.

Fixed mode disables `arenaReach` for the module. General mode can use that
runtime walk to find how far an escaping call's heap can rewind. The fixed
guarantee covers Wasm execution, excluding JS argument/result marshalling and
OS scheduling; it is not an audio-deadline guarantee. Prepare buffers before
processing and use the matching raw exports when the host must avoid marshalling.

### Shared memory

`jz.memory()` creates one memory for several modules, so one can read what
another allocated:

```js
const memory = jz.memory()
const a = jz('export const make = () => ({ x: 10, y: 20 })', { memory })
const b = jz('export const read = o => o.x + o.y', { memory })

b.exports.read(a.exports.make()) // 30
```

`memory: { shared: true }` compiles for threads, with `Atomics` lowering to
wasm atomics. Shared typed arrays and numeric scalars cross; strings, objects and
Symbols stay local to their instance. Symbol values retain identity and description
across ordinary host calls, and `Symbol.for` uses the host registry.

## WASI

A `--host wasi` module is a WASI command: its `_start`, which `wasmtime` runs, runs the top-level
code, then the program's own `export function _start()` where it has one, then the timers they
armed until none is pending. A program that exports its own `_initialize` and no `_start` is a
reactor instead: its `_initialize` runs the top-level code, then its body. Every other export runs
the top-level code first where the entry has not, so the module also serves `wasmtime --invoke f`; `run` and every other name are ordinary
exports. In a JS host, `instantiate()` runs the top-level code and drives the timers;
`instance.exports._start()` runs the rest of the command.
`process.exit(code)` ends the command with that status (WASI `proc_exit`): nothing after it runs,
no `finally` either. The code converts as an int32 does, and none is 0; `wasmtime` takes 0 to 125.
It is the one member of `process` a WASI module has.
jz has no sockets: a server reads its connection from stdin and answers on stdout, a process per
connection, as WASI or as a [native executable](../scripts/native/README.md#a-server).
