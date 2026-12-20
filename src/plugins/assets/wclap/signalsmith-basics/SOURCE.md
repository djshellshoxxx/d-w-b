# Signalsmith Basics WCLAP bundle (prebuilt, vendored unmodified)

| file | bytes | sha256 |
|---|---|---|
| basics.wclap.tar.gz | 217167 | 79fff879aca3aff7042344fff1ae905230a63e7bc30a2faac8cea72b640ff9a2 |
| LICENSE.txt | | b81eab3abab58e20eb74c74e70b8f3cbf7160ae3b3f1951b8f5e6692b52d10b5 |

- Origin: https://github.com/WebCLAP/examples/tree/dfb8220af7ce45bb0ab46baf8a37235f946703b3/signalsmith-basics (the file first appeared in examples commit d1e5a134ec36d3210674b94345294109ff7ad6c8; pinned commit above returns identical bytes).
- Source project: https://github.com/Signalsmith-Audio/basics, "Custom build with webview UIs" per the examples README. License: MIT, "Copyright 2022-2025 Signalsmith Audio / Geraint Luff" (LICENSE.txt copied from the examples repo directory).
- Archive: `.wclap.tar.gz` = `module.wasm` (651077 bytes) + `html/` (index.html, cbor.min.js, matsui-bundle.min.js). Plugins: chorus, crunch, freq-shifter, limiter, reverb, analyser. All expose `clap.webview/3` + `clap.gui`.
- Module imports `env.memory` (shared, initial 2 pages, max 32768) and WASI preview1. Works without cross-origin isolation only because the AudioWorklet creates the memory itself (no threads). See docs/PLUGIN_HOST_RESEARCH.md.
- No modifications.
