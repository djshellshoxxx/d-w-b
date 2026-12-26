# daewaeb-basics (own build)

| file | bytes | sha256 |
|---|---|---|
| basics.wclap.wasm | 15868 | a5bb17e03517817f55c5b35acc1ad7bb5ed4e94e2301052ed382b4c5d0412719 |

- Built from `src/plugins/sources/daewaeb-clap/` by `build.sh` (clang 18 `--target=wasm32` + wasm-ld 18, freestanding, no libc, no WASI). Rebuild gives the identical hash on the same toolchain (verified).
- Plugins: `app.daewaeb.gain` (stereo effect, params Gain dB + Invert), `app.daewaeb.synth` (8-voice polyBLEP synth, params Wave/Cutoff/Attack/Release/Level).
- License: own code, same license as the repo. CLAP headers: MIT, see `src/plugins/sources/third_party/clap/SOURCE.md`.
