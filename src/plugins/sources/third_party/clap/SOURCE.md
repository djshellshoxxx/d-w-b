# CLAP headers (vendored subset)

- Project: https://github.com/free-audio/clap, tag `1.2.11`, tag commit `e0657772aac32bb40ab383d9bc2e342ee77aab6a`.
- License: MIT, "Copyright (c) 2021 Alexandre BIQUE" (see `LICENSE`, sha256 ced49f9ef950277afdb56199369ea6e8165ebfdbfbb37ebfe1827e0de892088d).
- Content: transitive `#include` closure of `include/clap/clap.h` plus `include/clap/ext/draft/webview.h` (48 headers under `include/clap/`). Unmodified.
- Used by `src/plugins/sources/daewaeb-clap/build.sh` (`-I../third_party/clap/include`) and by `layout-check.c`, which `_Static_assert`s the wasm32 struct layouts the host in `src/plugins/wclap/wclap-core.mjs` hard-codes.
