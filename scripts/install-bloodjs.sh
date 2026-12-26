#!/bin/sh
# Installs BloodJS 0.5.1 (bona-sh/bloodjs) under <dir> for the bench's `bloodjs`,
# `bloodjs-aot` and `bloodjs-aot-wasm` lanes (bench/bench.mjs): the release's own
# executable, checked by its SHA-256 (the release's SHA256SUMS.txt) before it runs, and
# named for its release, which the command does not print. Runs a script in the
# interpreter, and builds a module ahead of time both ways with the Blood that
# scripts/install-blood.sh installed (BLOOD_BIN, BLOOD_CC, BLOOD_WASM_LD), then prints
# the environment the lanes read as KEY=value lines, for $GITHUB_ENV; everything else
# goes to stderr. Linux x86-64; needs curl, that Blood and node.
#   scripts/install-bloodjs.sh "$RUNNER_TEMP/bloodjs" >> "$GITHUB_ENV"
set -eu
dir=${1:?usage: install-bloodjs.sh <dir>}
: "${BLOOD_BIN:?install Blood first: scripts/install-blood.sh}"
exec 3>&1 1>&2
here=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$dir/smoke"
dir=$(cd "$dir" && pwd)
export HOME="$dir/home" BLOOD_CALLS=off BLOOD_TOOLCHAIN=local BLOOD_TOOLCHAIN_AUTO=0

BLOODJS_BIN="$dir/bloodjs-0.5.1"
curl -fsSL -o "$BLOODJS_BIN" https://github.com/bona-sh/bloodjs/releases/download/v0.5.1/bloodjs-linux-x86_64
echo "cc186e6fd47833abf8fb10c754581fcbe37cd65724465c82c268dcc3f82d7d80  $BLOODJS_BIN" | sha256sum -c -
chmod +x "$BLOODJS_BIN"
export BLOODJS_BIN

printf 'console.log(performance.now() > 0 ? "bloodjs ready" : "bad clock")\n' > "$dir/smoke/ready.js"
test "$("$BLOODJS_BIN" --unlimited --max-mem 0 "$dir/smoke/ready.js")" = 'bloodjs ready'

# The ahead-of-time lanes' module, packages and flags (bench/_lib/bloodjs.js,
# bench/bench.mjs), on a case that times a sum: 12 runs of 1000 integers.
node --input-type=module -e '
  const { aotModule } = await import(process.argv[1])
  const source = `const main = () => {
    let sum = 0
    const t0 = performance.now()
    for (let i = 0; i < 1000; i++) sum += i
    const ms = performance.now() - t0
    printResult(ms >= 0 && ms < 1000 ? 7 : 0, sum, 1000, 1, 12)
  }`
  ;(await import("node:fs")).writeFileSync(process.argv[2], aotModule(source, "main"))
' "$here/bench/_lib/bloodjs.js" "$dir/smoke/sum.js"
for as in native wasm; do
  "$BLOODJS_BIN" --aot "$dir/smoke/sum.js" -o "$dir/smoke/$as.blood"
  node --input-type=module -e '
    const { aotPackage } = await import(process.argv[1])
    aotPackage(process.argv[2], process.argv[2] + ".blood", process.argv[3] === "wasm")
  ' "$here/bench/_lib/bloodjs.js" "$dir/smoke/$as" "$as"
done
expected='median_us=7 checksum=499500 samples=1000 stages=1 runs=12'
(cd "$dir/smoke/native" && BLOOD_CPU=native "$BLOOD_BIN" build --opt 3 --lto thin -o "$dir/smoke/sum")
test "$("$dir/smoke/sum")" = "$expected"
(cd "$dir/smoke/wasm" && "$BLOOD_BIN" build --target wasm32-wasip1 --opt 3 -o "$dir/smoke/sum.wasm")
# (the lane's runner repeats a program by the pass rule: its first line is the program's)
node --no-warnings "$here/bench/_lib/run-wasi.mjs" "$dir/smoke/sum.wasm" > "$dir/smoke/out"
test "$(head -n 1 "$dir/smoke/out")" = "$expected"
rm -r "$dir/smoke"

printf 'BLOODJS_BIN=%s\n' "$BLOODJS_BIN" >&3
