#!/bin/sh
# Installs nish 0.70.0 (amritk/nish) under <dir>, with the WASI sysroot and wasm32
# builtins of wasi-sdk 24 its wasm build links against, for the bench's `nish` and
# `nish-wasm` lanes (bench/bench.mjs). Every download is checked by its SHA-256 (nish's
# from the release's SHA256SUMS, wasi-sdk's computed here: its release lists none).
# Builds a program both ways and runs it, then prints the environment the lanes read as
# KEY=value lines, for $GITHUB_ENV; everything else goes to stderr.
# Linux x86-64; needs curl, clang, lld (wasm-ld beside clang) and node.
#   scripts/install-nish.sh "$RUNNER_TEMP/nish" >> "$GITHUB_ENV"
set -eu
dir=${1:?usage: install-nish.sh <dir>}
exec 3>&1 1>&2
export NISH_NO_UPDATE_CHECK=1   # a compile on a terminal asks GitHub for a newer release otherwise

fetch() {   # url sha256 file
  curl -fsSL -o "$3" "$1"
  echo "$2  $3" | sha256sum -c -
}
mkdir -p "$dir/wasi"
fetch https://github.com/amritk/nish/releases/download/v0.70.0/nish-0.70.0-x86_64-linux.tar.gz \
  290c4a849b7dadea210e7d945b2db01ce4ad8c2f7730eb4efc3a2cfb7f2414d7 "$dir/nish.tar.gz"
tar xzf "$dir/nish.tar.gz" -C "$dir" --strip-components=1
# build.sh finds the builtins unpacked beside the sysroot (<sysroot>/../libclang_rt.builtins-wasm32*/).
fetch https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-24/wasi-sysroot-24.0.tar.gz \
  35172f7d2799485b15a46b1d87f50a585d915ec662080f005d99153a50888f08 "$dir/wasi-sysroot.tar.gz"
fetch https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-24/libclang_rt.builtins-wasm32-wasi-24.0.tar.gz \
  7e33c0df758b90469b1de3ca158e2d0a7f71934d5884525ba6a372de0b3b0ec7 "$dir/wasi-builtins.tar.gz"
tar xzf "$dir/wasi-sysroot.tar.gz" -C "$dir/wasi"
tar xzf "$dir/wasi-builtins.tar.gz" -C "$dir/wasi"
rm "$dir/nish.tar.gz" "$dir/wasi-sysroot.tar.gz" "$dir/wasi-builtins.tar.gz"
export WASI_SYSROOT="$dir/wasi/wasi-sysroot-24.0"

nish="$dir/bin/nish"
test "$("$nish" --version)" = 'nish 0.70.0'
smoke="$dir/smoke"
mkdir -p "$smoke/ir"
printf 'export const main = (): i32 => {\n  console.log("nish ready")\n  return 0\n}\n' > "$smoke/ready.ts"
# the native lane's build
"$nish" "$smoke/ready.ts" --allow-panics --link "$smoke/ready" --profile speed
test "$("$smoke/ready")" = 'nish ready'
# the wasm lane's: the IR for wasm32-wasi, linked by build.sh with its fastest wasm options
"$nish" "$smoke/ready.ts" --allow-panics --target wasm32-wasi -o "$smoke/ir/"
"$dir/scripts/build.sh" "$smoke/ir/"*.ll "$dir/runtime/runtime.c" -o "$smoke/ready.wasm" --profile wasi --opt speed --cpu simd128
test "$(node --no-warnings -e '
  const { WASI } = require("node:wasi"), f = process.argv[1]
  const wasi = new WASI({ version: "preview1", args: [f], returnOnExit: true })
  wasi.start(new WebAssembly.Instance(new WebAssembly.Module(require("node:fs").readFileSync(f)), wasi.getImportObject()))
' "$smoke/ready.wasm")" = 'nish ready'
rm -r "$smoke"

printf 'NISH_BIN=%s\nNISH_NO_UPDATE_CHECK=1\nWASI_SYSROOT=%s\n' "$nish" "$WASI_SYSROOT" >&3
