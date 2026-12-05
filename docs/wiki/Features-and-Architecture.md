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
| Web Audio engine | Schedule notes and drum hits against the audio clock. Bridge can play a media mix with the composition once or repeat the selected loop region at original audio speed. |
| Web Locks and BroadcastChannel | Allow one Bridge owner for each named session and carry snapshots and edit commands between same-origin tabs. |
| Media core and renderers | Decode supported WAVs, keep original source bytes, and render selections, arrangements, mixes and serial effects. |
| IndexedDB and portable files | Keep local recovery checkpoints and independent downloadable backups. Source bytes travel inside the media project formats. |
| Recorder AudioWorklet | Capture mono/stereo input while reporting levels. Stored partial capture checkpoints and finalized takes are handled separately. |
| Effects rack | Contour EQ, Press compressor and Drift delay process local WAVs in the serial order shown in Connections. Front-panel placement is a separate setting. |

Third-party WebCLAP and WAM 2 hosting, native desktop project import, aligned overdubbing, and buses/sends automation are roadmap items. The Effects rack currently provides display slots for the two proposed plugin formats.

**Loop playback and export.** Bridge and connected tools share the same loop
region within the eight-beat composition. Short audio leaves silence through the
loop end; the source file remains unchanged. A tempo change with attached audio
stops playback at zero. The portable bundle and recovery retain the loop setting
and complete audio together. WAV export always renders the full composition and
attached media once, with their normal tails, independently of the playback loop.

**Attached stem balance.** Bridge and the connected Mixer expose each stem's
gain, pan, mute and solo and a shared media submix level. A changed setting stops
playback at zero and becomes one complete, undoable media edit while preserving
the original WAV bytes. Connected tools receive control metadata without audio
bytes. A gesture is tied to the revision and owner where it began; concurrent
changes cancel the unfinished edit. Complete bundles, recovery and export remain
managed from Bridge.

[Source modules](https://github.com/djshellshoxxx/d-w-b/tree/main/src/core) · [Feature roadmap](https://github.com/djshellshoxxx/d-w-b/blob/main/docs/ROADMAP.md) · [Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/)
