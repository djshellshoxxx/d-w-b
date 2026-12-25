# Features and architecture

Each workspace loads from its own static HTML entry point. Piano Roll and the built-in Mixer can run standalone or attach to a session. Recorder, Audio Editor, Arranger, Instruments, Effects, Export, and the imported-audio Mixer have independent workflows. Portable files carry work between them.

## Audio and project formats

| Format | Create or reopen in | What it preserves |
| --- | --- | --- |
| `.daewaeb.json` | Piano Roll, built-in Mixer, Bridge | Composition, synth, drum and mixer settings, transport and project data. An attached media mix needs a Bridge bundle. |
| `.daewaeb-bridge` | Bridge | Composition and optional imported media mix. Bridge can render a selected bundle offline. |
| `.daewaeb-mix` | Imported audio mixer and Bridge | Original WAVs plus mix name, track gain, pan, mute, solo and master gain. |
| `.daewaeb-arrangement` | Arranger | Original source WAVs and clip positions, source ranges and mix settings. Split clips can share source audio. |
| `.daewaeb-edit` | Audio Editor | Original WAV, edited range and processing, including undo/redo ancestry. |
| `.daewaeb-instrument` | Instruments | Synth waveform, attack, release and cutoff. |
| `.daewaeb-fx` | Effects | Rack devices, parameters, bypass, visual arrangement, serial routing and view. Supply the source WAV separately. |
| `.mid` | Export MIDI from Piano Roll | Type 1 Standard MIDI File with tempo, meter, synth notes and drum events. Audio and sound presets are separate. |
| `.wav` | Recorder, editors, mixers, Effects, Bridge and Export | Rendered PCM samples. A WAV can become the input for another tool. |

The standalone Export workspace renders the composition, Bridge, mix, arrangement and editor formats. It can also validate and copy an existing PCM16 WAV. Keep rendered channels or output mono by averaging channels or selecting left or right. WAV pass-through with the default channel option preserves the entire file, including RIFF metadata.

**Import limits.** Audio files must be 16-bit integer PCM in a RIFF/WAVE container, mono or stereo, with an 8–48 kHz sample rate. Each file is limited to 60 seconds and 16 MiB. Imported mixes and arrangements require a common sample rate, at most eight tracks or clips, at most 16 MiB of source WAV data and a six-million decoded-sample budget. The Arranger timeline is 60 seconds long.

## What runs where

| Component | Responsibility |
| --- | --- |
| Project and session controllers | Validate edits, advance revisions, keep bounded history, and route commands to the session owner. |
| Web Audio engine | Schedule notes and drum hits against the audio clock. Bridge can play a media mix and composition together in a single pass. |
| Web Locks and BroadcastChannel | Allow one Bridge owner for each named session and carry snapshots and edit commands between same-origin tabs. |
| Media core and renderers | Decode supported WAVs, keep original source bytes, and render selections, arrangements, mixes and serial effects. |
| IndexedDB and portable files | Keep local recovery checkpoints and independent downloadable backups. Source bytes travel inside the media project formats. |
| Recorder AudioWorklet | Capture mono/stereo input while reporting levels. Stored partial capture checkpoints and finalized takes are handled separately. |
| The rack page | The home page is a rack of units whose rear-panel cables are real audio, MIDI and session routing. It owns the one AudioContext (created on the first gesture), builds its graph from the cables, and stores the rack in IndexedDB. |
| Plugin hosts | The HX-C (WebCLAP) and HX-W (WAM 2) units load bundled plugins after verifying their SHA-256, or a plugin you supply. Plugin state is stored in the rack. |
| Recorder and Export units | The Recorder unit records plain, unaligned takes from its own input and adds them to the project. The Export unit renders the whole rack (cables, mixer, effects, plugin hosts) to a WAV; other export paths render the project alone. |
| Effects rack | Contour EQ, Press compressor and Drift delay process local WAVs in the serial order shown in Connections. Front-panel placement is a separate setting. The same three effects also exist as rack units. |

Native desktop project import and aligned overdubbing are roadmap items, and buses, per-channel sends and automation are partly built (see the roadmap). WebCLAP and WAM 2 plugin hosting exists for the named bundled builds listed in the repository's third-party notices; the standalone Effects page still only provides display slots for the two formats.

[Source modules](https://github.com/djshellshoxxx/d-w-b/tree/main/src/core) · [Feature roadmap](https://github.com/djshellshoxxx/d-w-b/blob/main/docs/ROADMAP.md) · [Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/)
