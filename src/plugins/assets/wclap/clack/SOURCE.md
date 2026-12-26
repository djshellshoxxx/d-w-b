# Clack example WCLAPs (prebuilt, vendored unmodified)

| file | bytes | sha256 |
|---|---|---|
| clack_plugin_gain.wasm | 139210 | a5a4fb24d5bd3a696e9c51dd683ce4fe0845b20e93703635d0982e9393aac008 |
| clack_plugin_polysynth.wasm | 155856 | 73bc777b3e481c163b0557012936387e218f6387bceb7ece30026aecd7d62fe1 |
| LICENSE-MIT.txt | | 5561edd4b9921683d98162f4321d0a146b2cf01f2413261d75a3b3878d83e124 |
| LICENSE-APACHE.txt | | cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30 |

- Origin: https://github.com/WebCLAP/examples/tree/dfb8220af7ce45bb0ab46baf8a37235f946703b3/clack (raw: `https://raw.githubusercontent.com/WebCLAP/examples/dfb8220af7ce45bb0ab46baf8a37235f946703b3/clack/<file>`), commit dated 2026-01-29. Bytes re-downloaded from that commit and hash-compared.
- Source project: Clack (https://github.com/prokopyl/clack), Rust CLAP wrapper, by Adrien Prokopowicz. License: dual MIT OR Apache-2.0 (both texts above, copied from the examples repo directory).
- Plugin ids: `org.rust-audio.clack.gain` (effect, 1 param) and `org.rust-audio.clack.polysynth` (instrument, mono audio out, 1 param). CLAP 1.2.2 entry. Module has no imports, exports memory (17 pages) and a table: runs without WASI and without shared memory.
- No webview UI. No modifications. Re-verify: `sha256sum *.wasm`.
