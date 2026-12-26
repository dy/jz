#!/bin/sh
# Installs FTLC 0.4.24 (rysana-os/ftlc) under <dir> for the bench's `ftlc` and `ftlc-wasm`
# lanes (bench/bench.mjs): the release's compiler for x86-64 Linux, and the one for
# WebAssembly, which the release does not hold and its docs/build.md builds from source
# with the first. Each download is checked by its SHA-256 before anything of it runs: the
# compiler's from the release's checksums.txt, the source's (the release's commit)
# computed here, for the release lists none. Builds a program both ways and runs it, then
# prints the environment the lanes read as KEY=value lines, for $GITHUB_ENV; everything
# else goes to stderr. Linux x86-64 with AVX2; needs curl and node.
#   scripts/install-ftlc.sh "$RUNNER_TEMP/ftlc" >> "$GITHUB_ENV"
set -eu
dir=${1:?usage: install-ftlc.sh <dir>}
exec 3>&1 1>&2
here=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$dir/source" "$dir/smoke"
dir=$(cd "$dir" && pwd)
export HOME="$dir/home"

fetch() {   # url sha256 file
  curl -fsSL -o "$3" "$1"
  echo "$2  $3" | sha256sum -c -
}
ftlc="$dir/ftlc-x64-linux"
fetch https://github.com/rysana-os/ftlc/releases/download/0.4.24/ftlc-x64-linux \
  7244508f1d3121e284c6c90a952976ba20c1e3168bf7337dc977af154bb9aa7c "$ftlc"
chmod +x "$ftlc"
case "$("$ftlc" --version)" in 'ftlc 0.4.24 '*) ;; *) echo "not ftlc 0.4.24"; exit 1 ;; esac
fetch https://codeload.github.com/rysana-os/ftlc/tar.gz/2233c5577e30965c7735b2ea15bb3e5c34c0a0a5 \
  1c4f9f702a27b772925eb1c5efd7021d234735a13c93e6f4e3eeba14e6a48ff2 "$dir/source.tar.gz"
tar xzf "$dir/source.tar.gz" -C "$dir/source" --strip-components=1
rm "$dir/source.tar.gz"

# docs/build.md, "Other targets", with the target's own two defines (src/targets.h)
target=wasm32-wasi
build() { "$ftlc" -std=c++23 -O3 -Wno-unused-parameter "$@"; }
(
  cd "$dir/source"
  gen=build/gen/$target
  mkdir -p "$gen"
  build src/tools/mkembed.cpp -o build/mkembed
  build/mkembed src "$gen" "$target"
  build -DFTL_ARCH_WASM32 -DFTL_OS_WASI -Isrc "-I$gen" src/tools/mkimage.cpp -o "build/mkimage-$target"
  "build/mkimage-$target" "$gen/libimage.bin" "$gen/libimage_embed.cpp"
  build -DFTL_ARCH_WASM32 -DFTL_OS_WASI -Isrc "-I$gen" src/unity.cpp -static -o "$dir/ftlc-$target"
)
rm -r "$dir/source"
wasm="$dir/ftlc-$target"
case "$("$wasm" --version)" in "ftlc 0.4.24 ($target"*) ;; *) echo "not ftlc 0.4.24 for $target"; exit 1 ;; esac

# The lanes' flags (bench/bench.mjs), on a program that prints and reads the clock.
cat > "$dir/smoke/ready.c" <<'C'
#include <stdio.h>
#include <time.h>
int main(void) {
  struct timespec t;
  puts(clock_gettime(CLOCK_MONOTONIC, &t) == 0 && t.tv_sec + t.tv_nsec > 0 ? "ftlc ready" : "bad clock");
}
C
"$ftlc" -O3 -march=native -o "$dir/smoke/ready" "$dir/smoke/ready.c" -lm
test "$("$dir/smoke/ready")" = 'ftlc ready'
"$wasm" -O3 -o "$dir/smoke/ready.wasm" "$dir/smoke/ready.c"
# (the lane's runner repeats a program by the pass rule: its first line is the program's)
node --no-warnings "$here/bench/_lib/run-wasi.mjs" "$dir/smoke/ready.wasm" > "$dir/smoke/out"
test "$(head -n 1 "$dir/smoke/out")" = 'ftlc ready'
rm -r "$dir/smoke"

printf 'FTLC_BIN=%s\nFTLC_WASM_BIN=%s\n' "$ftlc" "$wasm" >&3
