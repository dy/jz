#!/bin/sh
# Installs Blood 0.0.22 (anomalyco/blood) under <dir> for the bench's `blood` and
# `blood-wasm` lanes (bench/bench.mjs): the release's own archive, checked by its SHA-256
# (its .sha256 file's), unpacked and nothing else. Builds a program both ways and runs it,
# then prints the environment the lanes read as KEY=value lines, for $GITHUB_ENV;
# everything else goes to stderr. What the compiler caches stays under <dir>.
# Linux x86-64 with AVX2; needs curl, clang 16 or newer, lld (wasm-ld beside clang) and node.
#   scripts/install-blood.sh "$RUNNER_TEMP/blood" >> "$GITHUB_ENV"
set -eu
dir=${1:?usage: install-blood.sh <dir>}
exec 3>&1 1>&2
here=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$dir/smoke"
dir=$(cd "$dir" && pwd)
# no log of calls, and no other release fetched for a package that names one
export HOME="$dir/home" BLOOD_CALLS=off BLOOD_TOOLCHAIN=local BLOOD_TOOLCHAIN_AUTO=0

curl -fsSL -o "$dir/blood.tar.gz" https://github.com/anomalyco/blood/releases/download/v0.0.22/blood-0.0.22-linux-x86_64.tar.gz
echo "f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b  $dir/blood.tar.gz" | sha256sum -c -
tar xzf "$dir/blood.tar.gz" -C "$dir"
rm "$dir/blood.tar.gz"
blood="$dir/blood"
case "$("$blood" --version)" in 'blood 0.0.22 '*) ;; *) echo "not blood 0.0.22"; exit 1 ;; esac

BLOOD_CC=$(command -v clang)
BLOOD_WASM_LD=$("$BLOOD_CC" -print-prog-name=wasm-ld)
[ -x "$BLOOD_WASM_LD" ] || BLOOD_WASM_LD=$(command -v wasm-ld)
export BLOOD_CC BLOOD_WASM_LD

# The lanes' packages and flags (bench/_lib/blood.js, bench/bench.mjs), on a program that
# prints and reads the clock, which the wasm build imports.
cat > "$dir/smoke/ready.blood" <<'BLOOD'
namespace bench

pub fn main() fails { std.sys.IoError } {
    provide { std.sys.Clock.Live, std.sys.SystemStdio } {
        let ready = if std.sys.Clock.now() > 0 { "blood ready" } else { "bad clock" }
        std.sys.Stdio.write_out("$ready\n")?
    }
}
BLOOD
node --input-type=module -e '
  const { bloodPackage } = await import(process.argv[1])
  bloodPackage(process.argv[3] + "/native", process.argv[2])
  bloodPackage(process.argv[3] + "/wasm", process.argv[2], true)
' "$here/bench/_lib/blood.js" "$dir/smoke/ready.blood" "$dir/smoke"
(cd "$dir/smoke/native" && BLOOD_CPU=native "$blood" build --lto thin -o "$dir/smoke/ready")
test "$("$dir/smoke/ready")" = 'blood ready'
(cd "$dir/smoke/wasm" && "$blood" build --target wasm32-wasip1 -o "$dir/smoke/ready.wasm")
# (the lane's runner repeats a program by the pass rule: its first line is the program's)
node --no-warnings "$here/bench/_lib/run-wasi.mjs" "$dir/smoke/ready.wasm" > "$dir/smoke/out"
test "$(head -n 1 "$dir/smoke/out")" = 'blood ready'
rm -r "$dir/smoke"

printf 'BLOOD_BIN=%s\nBLOOD_CC=%s\nBLOOD_WASM_LD=%s\n' "$blood" "$BLOOD_CC" "$BLOOD_WASM_LD" >&3
