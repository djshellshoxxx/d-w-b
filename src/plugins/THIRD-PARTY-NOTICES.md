# Third-party notices (plugin host)

The authoritative list is `THIRD-PARTY-NOTICES.md` at the repository root. This copy ships with the site because the static package contains `src/` only.

| item | SPDX | where | evidence |
|---|---|---|---|
| CLAP headers (free-audio/clap 1.2.11, Alexandre BIQUE) | MIT | `sources/third_party/clap/` | file |
| daewaeb basics (own work) | MIT | `assets/wclap/daewaeb-basics/` | own code |
| Clack gain + polysynth (prokopyl/clack via WebCLAP/examples dfb8220) | MIT OR Apache-2.0 | `assets/wclap/clack/` (licence texts included) | file |
| Signalsmith Basics (Signalsmith Audio / Geraint Luff) | MIT | `assets/wclap/signalsmith-basics/` | file |
| signalsmith-clap-cpp examples (Geraint Luff) | BSL-1.0 | `assets/wclap/signalsmith-clap-cpp/` | file |
| WAM SDK 0.0.12 (webaudiomodules/sdk) | MIT AND MPL-2.0 (RingBuffer) | `assets/wam/sdk/` | MIT: package metadata only (no LICENSE file upstream); MPL-2.0: file |
| Burns Audio WAMs delay + synth101 (boourns/burns-audio-wam 0.2.54) | MIT | `assets/wam/burns-delay/`, `assets/wam/burns-synth101/` | package metadata only, no LICENSE file upstream: UNVERIFIED |

Embedded runtime code in the prebuilt wasm (Rust std, wasi-libc, libc++) and two minified helper scripts in the Signalsmith editor are UNVERIFIED;
see the root file. Nothing is modified; every asset is pinned by sha256 in `registry.json` and refused if the hash differs.
