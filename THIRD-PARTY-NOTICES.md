# Third-party notices

## Current package disposition

The reviewed successor retains the historical donor assets in this repository
for provenance and review. Catalogue entries for Burns WAMs and the prebuilt
Signalsmith/Clack plugins are now `dev-only`; only the two source-built MIT
daewaeb plugins are offered by default. The Pages package omits the entire WAM
asset/SDK directory and those three prebuilt WebCLAP directories. It includes
this notice. Saved projects keep unavailable plugin state through labeled
placeholders. No missing upstream license evidence has been treated as approval.

The catalogue and historical evidence below describe the retained donor bytes;
references to their shipment are historical, not the current public artifact.

daewaeb's own code is MIT (see `LICENSE`). The plugin host (`src/plugins/`) ships a small catalogue of third-party plugins and the libraries
they need, unmodified. This file lists every one of them: where it came from, which exact version, its SPDX licence, where the files are, and
how good the licence evidence is. Nothing here is modified; every binary or bundle is pinned by sha256 in `src/plugins/registry.json` and the
host refuses to run a file whose hash differs. Per-folder `SOURCE.md` files give byte sizes, hashes and download provenance.

**Evidence levels.** `FILE` = the licence text (with copyright holder) is in the upstream repository or in the vendored folder.
`METADATA-ONLY` = the only licence statement is the `license` field of the package that the bytes were taken from; there is no licence text and
no copyright line anywhere upstream. `UNVERIFIED` = nothing was found; the entry says what is assumed.

## Items needing a decision (read this first)

| item | problem | what ships today | how to remove it |
|---|---|---|---|
| Burns Audio WAMs (`com.sequencerParty.simpleDelay`, `com.sequencerParty.synth101`) | `boourns/burns-audio-wam` has **no LICENSE file** (also none in `boourns/wam-community`). The only statement is `"license": "MIT"` (author "Tom Burns") in the npm package the files came from, plus a README that invites copying and self-hosting. No copyright line or year exists. | Shipped, `status: "ok"`, `licenseEvidence: "package-metadata"` in `registry.json`. | Set `"status": "dev-only"` and a `"reason"` on the two entries in `src/plugins/registry.json`. They are then absent from `listPlugins()` and refuse to load unless `loadPlugin(..., {allowDevOnly: true})`. Delete `src/plugins/assets/wam/burns-*` to remove the bytes. Ask the author (https://github.com/boourns/burns-audio-wam/issues) for a LICENSE file before relying on them in a public release. |
| WAM SDK `@webaudiomodules/sdk@0.0.12` | Repo `webaudiomodules/sdk` has **no LICENSE file**; the package declares `MIT`. The sibling repo `webaudiomodules/api` does carry an MIT LICENSE ("Copyright (c) 2015 Web Audio Modules (WAMs)"). The RingBuffer part is MPL-2.0 with its own licence file. | Shipped. Needed by both Burns plugins and by any user WAM. | Same switch: without the SDK no WAM loads. Delete `src/plugins/assets/wam/sdk` and `runtime.wamSdk` to remove WAM support entirely. |
| wasm runtime libraries inside the Signalsmith binaries | The WASI-SDK builds statically contain wasi-libc and LLVM libc++ code. Their notices are not in the upstream folders we copied from. | Shipped. wasi-libc is MIT/Apache-2.0-with-LLVM-exception/CC0 (musl-derived parts MIT, dlmalloc public domain); libc++ is Apache-2.0 WITH LLVM-exception. Those licences do not require a notice for binary redistribution of LLVM-exception code, but this is **UNVERIFIED** for the exact binaries. | Remove the two Signalsmith registry entries and `src/plugins/assets/wclap/signalsmith-*`. |
| `cbor.min.js`, `matsui-bundle.min.js` in the Signalsmith basics UI | Minified third-party helper libraries with no embedded notice (assumed to be the cbor-js and matsui-bundle libraries; **UNVERIFIED**). They are only served inside the plugin's sandboxed editor iframe. | Shipped inside `basics.wclap.tar.gz`. | Same as above. |

## Catalogue

### CLAP headers (build input of the daewaeb plugins)
- **What:** 48 C headers (the include closure of `clap/clap.h` plus the draft `ext/draft/webview.h`).
- **Source:** https://github.com/free-audio/clap, tag `1.2.11`, commit `e0657772aac32bb40ab383d9bc2e342ee77aab6a`.
- **Licence:** MIT, "Copyright (c) 2021 Alexandre BIQUE". Evidence: **FILE** (`LICENSE`, sha256 `ced49f9ef950277afdb56199369ea6e8165ebfdbfbb37ebfe1827e0de892088d`).
- **Files:** `src/plugins/sources/third_party/clap/` (headers, `LICENSE`, `SOURCE.md`). Used by `src/plugins/sources/daewaeb-clap/build.sh`.

### daewaeb basics (own work)
- **What:** `app.daewaeb.gain`, `app.daewaeb.synth`, built freestanding (no libc, no WASI) from `src/plugins/sources/daewaeb-clap/basics.c`.
- **Licence:** MIT, same as this repository. Evidence: own code. The CLAP headers above were compiled in.
- **Files:** `src/plugins/assets/wclap/daewaeb-basics/basics.wclap.wasm`.

### Clack example plugins (WebCLAP)
- **What:** `org.rust-audio.clack.gain`, `org.rust-audio.clack.polysynth` (prebuilt Rust wasm, unmodified).
- **Source:** https://github.com/WebCLAP/examples, directory `clack`, commit `dfb8220af7ce45bb0ab46baf8a37235f946703b3` (2026-01-29); project https://github.com/prokopyl/clack (Adrien Prokopowicz).
- **Licence:** `MIT OR Apache-2.0`. Evidence: **FILE** (`LICENSE-MIT.txt`, `LICENSE-APACHE.txt`, copied from the examples directory, sha256 in `SOURCE.md`).
- **Embedded code:** the wasm contains the Rust standard library and Clack/CLAP crates (all `MIT OR Apache-2.0`). The per-crate notice list is **UNVERIFIED** (not published with the prebuilt files).
- **Files:** `src/plugins/assets/wclap/clack/`.

### Signalsmith Basics (WebCLAP build with webview UIs)
- **What:** `uk.co.signalsmith.basics.{chorus,crunch,freq-shifter,limiter,reverb,analyser}` in one `.wclap.tar.gz` (wasm + HTML/JS editor).
- **Source:** https://github.com/Signalsmith-Audio/basics, packaged in https://github.com/WebCLAP/examples, directory `signalsmith-basics`, commit `dfb8220af7ce45bb0ab46baf8a37235f946703b3`.
- **Licence:** MIT, "Copyright 2022-2025 Signalsmith Audio / Geraint Luff". Evidence: **FILE** (`LICENSE.txt`, sha256 `b81eab3abab58e20eb74c74e70b8f3cbf7160ae3b3f1951b8f5e6692b52d10b5`).
- **Embedded code:** see "Items needing a decision" (wasi-libc, libc++, `cbor.min.js`, `matsui-bundle.min.js`): **UNVERIFIED**.
- **Files:** `src/plugins/assets/wclap/signalsmith-basics/`.

### signalsmith-clap-cpp example plugins (WebCLAP)
- **What:** `uk.co.signalsmith-audio.plugins.example-audio-plugin` (chorus) and `example-synth`; `example-note-plugin` and `example-keyboard` are in the same archive but are registered `unsupported` (note-only plugins with no audio port, which the rack cannot route).
- **Source:** https://github.com/geraintluff/signalsmith-clap-cpp, packaged in https://github.com/WebCLAP/examples, directory `signalsmith-clap-cpp`, commit `dfb8220af7ce45bb0ab46baf8a37235f946703b3`.
- **Licence:** BSL-1.0 (Boost Software License 1.0). Evidence: **FILE** (`LICENSE.txt`, sha256 `c9bff75738922193e67fa726fa225535870d2aa1059f91452c411736284ad566`). BSL does not require a notice for binary redistribution; the text is kept anyway.
- **Embedded code:** WASI-SDK runtime (wasi-libc, libc++): **UNVERIFIED**, see above.
- **Files:** `src/plugins/assets/wclap/signalsmith-clap-cpp/`.

### Web Audio Modules SDK
- **What:** `index.js` = `dist/index.js` of npm `@webaudiomodules/sdk@0.0.12` (esbuild ESM bundle), byte-identical to the package.
- **Source:** https://github.com/webaudiomodules/sdk (head at research time `d425ee7ec0479b2a2ee0940374242356997b8ba6`, "0.0.12", 2024-07-26); tarball https://registry.npmjs.org/@webaudiomodules/sdk/-/sdk-0.0.12.tgz (sha512 integrity in `SOURCE.md`).
- **Licence:** `MIT` per `package.json` (author "WebAudioModules Working Group"). Evidence: **METADATA-ONLY** for the SDK itself (no LICENSE file in the repository). Companion `@webaudiomodules/api` (types only, not vendored) has an MIT LICENSE file upstream.
- **Contains MPL-2.0 code:** the `RingBuffer` implementation in the bundle is **MPL-2.0** ("MPL-2.0 License (see RingBuffer_LICENSE.txt)"; the licence text is vendored). MPL-2.0 is file-level copyleft: this host does not modify it and keeps the notice. If you ever edit the RingBuffer code you must publish that change. Evidence: **FILE** (`RingBuffer_LICENSE.txt`, sha256 `1f256ecad192880510e84ad60474eab7589218784b9a50bc7ceee34c2b91f1d5`).
- **Files:** `src/plugins/assets/wam/sdk/` (`index.js`, `package.json`, `RingBuffer_LICENSE.txt`, `SOURCE.md`).

### Burns Audio WAM plugins
- **What:** `com.sequencerParty.simpleDelay` (`dist/plugins/delay/*`) and `com.sequencerParty.synth101` (`dist/plugins/synth101/*`), webpack dev builds, unmodified.
- **Source:** npm `burns-audio-wam@0.2.54` (integrity in the `SOURCE.md` files), repository https://github.com/boourns/burns-audio-wam, head `30869512b1efe5743576cb43e124f62c14b43018` (2024-03-05). Author Tom Burns / Sequencer Party.
- **Licence:** `MIT` per `package.json`. Evidence: **METADATA-ONLY**. **There is no LICENSE file in the repository** (GitHub returns 404 for LICENSE, LICENSE.md, COPYING on `main`/`master`), none in `boourns/wam-community`, and no copyright line. The README states the plugins are meant to be copied and modified. Whether that grants redistribution rights is a judgement call: see "Items needing a decision".
- **Embedded libraries (inside the bundles):** `preact` (MIT, Jason Miller), `css-loader` runtime (MIT, Tobias Koppers), `@webaudiomodules/sdk` and `@webaudiomodules/sdk-parammgr` (MIT per package metadata). The synth101 bundle's two worklet files are Burns' own code.
- **Files:** `src/plugins/assets/wam/burns-delay/`, `src/plugins/assets/wam/burns-synth101/`.

## How redistribution is gated in the code

- `src/plugins/registry.json` carries `license` (SPDX), `licenseEvidence` (`file` | `package-metadata` | `unverified`), `source`, and `status`.
- `status: "unsupported"` entries never load. `status: "dev-only"` entries are hidden from `listPlugins()` and refuse to load unless the caller passes `allowDevOnly: true`, so an asset whose redistribution is not established can be kept for development without being offered.
- The static Pages workflow packages `src/` only. If `THIRD-PARTY-NOTICES.md` should ship with the site, the workflow's `git archive` path list needs it; `src/plugins/THIRD-PARTY-NOTICES.md` is a pointer that does ship.
