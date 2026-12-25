# Workspace contracts

Every implemented page has an independent workflow. The [usage guide](wiki/Usage-Guide.md) gives the exact controls and the [format reference](wiki/Features-and-Architecture.md) lists inputs and outputs.

The home page is **the rack** (`/`, `/bridge/` and `/studio/` are the same page): a full-viewport studio of cabinets with 16 units, each with a front (controls and live readouts) and a rear (jacks and patch cables that really route audio and MIDI). The units that open a tool (Piano Roll, Mixer, Effects, Recorder, Audio Editor, Arranger, Export) show it as a close-up (`<tool>/?embed=1`) over the rack, with a pop-out to the standalone page. Every tool below also works on its own at its own URL. The architecture is in [RACK_ARCHITECTURE.md](RACK_ARCHITECTURE.md) and the page layer in [src/rack/app/README.md](../src/rack/app/README.md).

![The Effects tool as a close-up over the rack](assets/closeup-effects.webp)

![A WebCLAP host unit with a plugin loaded](assets/plugin-host.webp)

| Tool | Supported workflow | Session integration |
| --- | --- | --- |
| Bridge (`/bridge/`, alias `/studio/`) | Own transport, save and restore checkpoints, migrate recovery, attach a portable media mix, open/save complete bundles and render a composition with stems. | One owner per named session. Piano Roll and the built-in Mixer can connect to it. |
| Piano Roll (`/piano-roll/`) | Compose, audition, undo, save and reopen notes, render WAV, and export a MIDI pattern. | Sends validated edits and receives snapshots from Bridge. |
| Mixer (`/mixer/`) | Hear and balance the built-in synth and drums in strip or waveform views. | Shares composition, transport and edit state with Bridge when connected. |
| Imported audio mixer (`/mixer/?media=1`) | Balance and preview PCM16 stems, undo edits, save/reopen an original-audio mix and render a stereo WAV. | Export the portable mix and attach it from Bridge. |
| Audio Editor (`/audio-editor/`) | Trim, apply gain/fades, preview, undo, export and split while retaining the original source WAV. | Exchange exported audio with other workspaces. |
| Arranger (`/arranger/`) | Place, split, trim, mix and preview clips on a sample-frame timeline. Keep source WAVs in the arrangement file or render a stereo mix. | Independent timeline with its own recovery and portable format. |
| Recorder (`/recorder/`) | Capture bounded mono/stereo audio, audition and save WAV. Recover a finalized take or inspect a partial checkpoint. | Export the take for other tools. Aligned recording into a Bridge track remains planned; the rack's Recorder unit adds plain, unaligned takes to the project's media mix. |
| Instruments (`/instruments/`) | Play the built-in synth onscreen or with a computer keyboard. Save or reopen its four sound parameters. | Independent audition and preset files. |
| Effects (`/effects/`) | Reorder built-in devices, render a WAV, compare original and processed audio, and transfer settings with a rack preset. | Independent offline processing. |
| Export (`/export/`) | Open supported audio and project files, render or cancel, select original channels or mono, and download the result. | Can render a saved Bridge bundle independently. |
| Plugin hosts (rack units HX-C WebCLAP and HX-W WAM 2; no standalone page) | Load a bundled plugin, play an instrument with the Audition key or a MIDI cable, run an effect on a patched audio cable, edit its parameters on the faceplate or in its editor, and keep its state across reloads. Add more host units from the dock's **+ Unit** menu. 14 named builds are catalogued. A plugin can also be supplied by URL or file (a WAM asks for confirmation first because it runs with full page privileges), but that choice is not restored after a reload. | The page that owns the audio session owns the plugin instances. |

## Rack units that are not tool pages

| Unit | What it does | Limits |
| --- | --- | --- |
| Recorder (front keys Rec / Stop) | **Rec** arms the input, a second **Rec** records from the unit's own input (the microphone, or a cable on its `in` jack), **Stop** commits the take: always to recorder recovery, and when the session allows (combined recovery migrated, Loop off, owner page, mix within the media caps) also to the attached media mix as one undoable edit. Otherwise the tray says why and offers **Download WAV**. | Plain capture of up to 60 s: no latency is measured or compensated, so it is not the aligned overdub of DW-050. Tested with Chrome's fake media device only. |
| Export (RENDER / CANCEL) and the Bridge EXPORT key | Render the whole rack offline (cables, mixer, EQ/compressor/delay, patchbay, plugin hosts, the attached mix, the Monitor) to `<project>-rack-mix.wav`, 16 bit stereo. | Excludes the metronome, microphone and line inputs, the Recorder and Audio Editor units, and anything a power-off unit gates. A plugin flagged `offlineRender:false` (Burns Synth-101) is reported and absent from the file. At most 120 s. The Studio dialog's Export WAV and the standalone Export page render the project alone. |
| Monitor, Patchbay, Contour EQ, Press compressor, Drift delay | The Monitor is the speaker and headphone output. The built-in effects share their node construction and parameter mapping with the Effects page's offline render. The 24-point patchbay patches stereo pairs. | The Press compressor's sidechain jack really keys the gain reduction when patched. |

## Format-specific behavior

- **Effects.** The signal follows the connection order. Contour uses low and high shelves around a peaking mid band. Press uses native compressor threshold, ratio, attack and release. Drift exposes delay time, feedback, wet stereo width and mix. Rendering keeps source sample rate, channel count and duration. Delay tails beyond that duration are cut. The compressor can introduce lookahead latency. Bypassed and empty host devices pass audio through.
- **Export.** The chosen input format determines the renderer. Composition and Bridge render at 44.1 kHz. Mix and arrangement rendering preserve source rate and default to stereo. Editor export preserves the source channel layout. Valid PCM16 WAV input is copied byte-for-byte with default channel settings. The optional mono conversion averages both channels or selects either channel.
- **Instruments.** The preset stores waveform, attack, release and cutoff. The selected keyboard octave is an audition setting. Presets contain up to 4 KiB of validated JSON.

## Acceptance requirements

A fresh direct URL must support the documented task. Exercise real playback or export, validate inputs, and verify that saved results reopen. Confirm that the UI preserves portable data when a recovery write fails or a session disconnects. Check desktop and narrow layouts separately from physical-device acceptance. Add specific plugin and hardware compatibility claims only after the named build or device has been tested.

[Roadmap and remaining gates](ROADMAP.md) · [Browser journeys](../scripts/browser-smoke.py)
