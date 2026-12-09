# Workspace contracts

Every implemented page has an independent workflow. The [usage guide](wiki/Usage-Guide.md) gives the exact controls and the [format reference](wiki/Features-and-Architecture.md) lists inputs and outputs.

| Tool | Supported workflow | Session integration |
| --- | --- | --- |
| Bridge (`/bridge/`, alias `/studio/`) | Own transport, save and restore checkpoints, migrate recovery, attach a portable media mix, open/save complete bundles and render a composition with stems. | One owner per named session. Piano Roll and the built-in Mixer can connect to it. |
| Piano Roll (`/piano-roll/`) | Compose, audition, undo, save and reopen notes, render WAV, and export a MIDI pattern. | Sends validated edits and receives snapshots from Bridge. |
| Mixer (`/mixer/`) | Hear and balance the built-in synth and drums in strip or waveform views; control attached stem gain, pan, mute, solo and media submix level when connected. | Shares composition, transport and edit state with Bridge. Stem changes stop playback at zero; complete media backup, export and history remain in Bridge. |
| Imported audio mixer (`/mixer/?media=1`) | Balance and preview PCM16 stems, undo edits, save/reopen an original-audio mix and render a stereo WAV. | Export the portable mix and attach it from Bridge. |
| Audio Editor (`/audio-editor/`) | Trim, apply gain/fades, preview, undo, export and split while retaining the original source WAV. | Exchange exported audio with other workspaces. |
| Arranger (`/arranger/`) | Place, split, trim, mix and preview clips on a sample-frame timeline. Keep source WAVs in the arrangement file or render a stereo mix. | Independent timeline with its own recovery and portable format. |
| Recorder (`/recorder/`) | Capture bounded mono/stereo audio, audition and save WAV. Recover a finalized take or inspect a partial checkpoint. | Export the take for other tools. Aligned recording into a Bridge track remains planned. |
| Instruments (`/instruments/`) | Play the built-in synth onscreen or with a computer keyboard. Save or reopen its four sound parameters. | Independent audition and preset files. |
| Effects (`/effects/`) | Reorder built-in devices, render a WAV, compare original and processed audio, and transfer settings with a rack preset. | Independent offline processing. |
| Export (`/export/`) | Open supported audio and project files, render or cancel, select original channels or mono, and download the result. | Can render a saved Bridge bundle independently. |
| Plugin workbench (planned) | Audition a qualified plugin, save its state, and render output. | WAM 2 and WebCLAP adapters remain planned. |

## Format-specific behavior

- **Effects.** The signal follows the connection order. Contour uses low and high shelves around a peaking mid band. Press uses native compressor threshold, ratio, attack and release. Drift exposes delay time, feedback, wet stereo width and mix. Rendering keeps source sample rate, channel count and duration. Delay tails beyond that duration are cut. The compressor can introduce lookahead latency. Bypassed and empty host devices pass audio through.
- **Export.** The chosen input format determines the renderer. Composition and Bridge render at 44.1 kHz. Mix and arrangement rendering preserve source rate and default to stereo. Editor export preserves the source channel layout. Valid PCM16 WAV input is copied byte-for-byte with default channel settings. The optional mono conversion averages both channels or selects either channel.
- **Instruments.** The preset stores waveform, attack, release and cutoff. The selected keyboard octave is an audition setting. Presets contain up to 4 KiB of validated JSON.

## Acceptance requirements

A fresh direct URL must support the documented task. Exercise real playback or export, validate inputs, and verify that saved results reopen. Confirm that the UI preserves portable data when a recovery write fails or a session disconnects. Check desktop and narrow layouts separately from physical-device acceptance. Add specific plugin and hardware compatibility claims only after the named build or device has been tested.

[Roadmap and remaining gates](ROADMAP.md) · [Browser journeys](../scripts/browser-smoke.py)
