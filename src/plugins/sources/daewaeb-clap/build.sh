#!/usr/bin/env bash
# Builds dæwæb Basics to a WCLAP: wasm32, freestanding, zero imports. Needs clang with the wasm32 target + wasm-ld (no wasi-sdk, no emscripten).
# Usage: build.sh [out.wasm]      verified: Ubuntu clang 18.1.3 + wasm-ld 18
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$here/../../assets/wclap/daewaeb-basics/basics.wclap.wasm}"
mkdir -p "$(dirname "$out")"
clang --target=wasm32 -O2 -ffreestanding -fno-builtin-malloc -fno-builtin-free -nostdlib -fno-exceptions -fno-rtti \
  -mbulk-memory -Wall -Wextra -Wno-unused-function \
  -I"$here/../third_party/clap/include" \
  -Wl,--no-entry -Wl,--export=clap_entry -Wl,--export-memory -Wl,--export-table -Wl,--growable-table \
  -Wl,-z,stack-size=131072 -Wl,--strip-all \
  "$here/basics.c" -o "$out"
# fail the build if the layout assumptions of the JS host drift
clang --target=wasm32 -ffreestanding -fsyntax-only -I"$here/../third_party/clap/include" "$here/layout-check.c"
echo "built $out ($(wc -c <"$out") bytes)"
