# Burns Audio WAM: Synth-101 (vendored, unmodified)

| file | bytes | sha256 |
|---|---|---|
| index.js | 201805 | 2ee9527cfb835a52651bd93f85db88f8e3cc56cf5c3dfcbee81a6c5437cb24b8 |
| EnvelopeGeneratorProcessor.js | 6522 | b553b9f79f7edfbe287dd35fab40f93df5e8b2a57c37f3c71ee3188ffeec9180 |
| SlewProcessor.js | 2529 | 184e5841ff46e0f8213d1c9016f9e8cf6ae74df7eb4a7e5a82abcf1a9ad10042 |
| descriptor.json | 500 | 8bbf7df2629f269d055fdf3c89a9ad82596db80df3363a8180c096d899543577 |
| screenshot.png | 57928 | 1aea513599d9aa5d045ec63df2b53ff48592b6cdaa644ab7b4ffa7548199414a |

- Origin: npm `burns-audio-wam@0.2.54`, files `dist/plugins/synth101/*` (e.g. https://cdn.jsdelivr.net/npm/burns-audio-wam@0.2.54/dist/plugins/synth101/index.js). npm integrity `sha512-yc/roDF5W6JHJ+FSg5zq4JIbzwiovGHwicl6qrL8E5hpMpu0EzMlICzjEOlGuetKaInX6nwKFXgAMHgPUMIDdw==`, shasum `a2fbd6e8cb1bea2cc89036e571d7379d6814253f`. Bytes re-downloaded and hash-compared.
- Repo: https://github.com/boourns/burns-audio-wam, head at research time `30869512b1efe5743576cb43e124f62c14b43018` (2024-03-05). Author Tom Burns / Sequencer Party.
- License: npm package.json `"license": "MIT"`, author "Tom Burns". The GitHub repo has NO LICENSE file: the MIT claim rests on package metadata alone (UNVERIFIED beyond that). Keep this note; ask the author for a LICENSE file before any public release if risk matters.
- WAM id `com.sequencerParty.synth101`, instrument, MIDI in, audio out. Software clone of a Roland SH-101 style mono synth.
- Build is webpack dev-mode (`eval` modules): needs `unsafe-eval` if a CSP is ever added. Known limit: silent in OfflineAudioContext (works in realtime AudioContext).
