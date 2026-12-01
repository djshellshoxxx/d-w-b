# Standalone tool contracts

All tools below are planned. Every page must do useful work without another dæwæb page, a Studio session, or a backend audio-processing service. Portable files must support moving work between tools even before Studio integration exists.

| Tool and path | Independent workflow | Connected behavior |
| --- | --- | --- |
| Mixer `/mixer/` | Import multiple audio files; adjust gain, pan, mute, solo; audition; save/reopen; export mix | Control existing Studio tracks, routing, sends, and effects |
| Piano roll `/piano-roll/` | Create/edit notes, timing, velocity and tempo; play through a bundled instrument; save/reopen; export MIDI and audio as qualified | Edit a selected MIDI clip and play its shared instrument |
| Audio editor `/audio-editor/` | Import; inspect waveform; select, trim, split, fade, adjust gain; preview; undo; export | Edit a clip or create a processed asset while preserving original media |
| Arranger `/arranger/` | Import media; create tracks/clips; move/trim/loop; play; save/reopen; export | Edit the Studio timeline through shared commands |
| Recorder `/recorder/` | Select available input; show levels; record; audition; download | Record to an armed track with verified transport alignment |
| Instruments `/instruments/` | Play an included instrument using onscreen controls; edit sound; save/reopen presets | Add or control a shared instrument instance |
| Effects `/effects/` | Load audio; add/reorder effects; compare bypassed/processed output; save chain; render | Edit an existing track/bus chain |
| Export `/export/` | Open supported audio/project files; choose output settings; render and download; show progress/cancel | Render a stable project snapshot, selected range, or supported stems |
| Plugins `/plugins/` | Load supported plugin; inspect controls; supply test audio/notes; audition; save/reopen settings | Add a plugin or control an existing instance in the shared engine |
| Studio `/studio/` | Create/open/save/recover a production project with transport and project overview | Coordinate attached tools, media, engine ownership, history, and persistence |

## Completion requirements

- A fresh direct URL load provides the controls necessary for the task.
- Standalone work can be saved/exported without a Studio controller.
- A bundled sound source lets composition/instrument tools work without hardware MIDI.
- Missing input, unsupported formats, unavailable devices/plugins, and failed exports are reported clearly.
- Closing an unrelated tool does not stop standalone work.
- Connecting a tool preserves or deliberately transfers its existing work.
- The same content can be reopened with documented dependencies.
- Actual output and browser/device behavior are verified.

A plugin catalog without auditioning, an export page containing only links, or an editor page with placeholder controls does not meet these contracts.


### DW-027 local Export candidate
Standalone /export/ accepts .daewaeb.json, .daewaeb-bridge, .daewaeb-mix, .daewaeb-arrangement, .daewaeb-edit and bounded mono/stereo PCM16 WAV. Existing validators enforce source bounds. Render through each format's existing export path (composition/Bridge stereo 44.1 kHz, mix/arrangement stereo at original rate, editor original rate/layout, WAV exact copy). One render at a time, explicit result download; old result revoked on new selection, rerender or page hide. No recovery writes, uploads, live session, external format support or plugin processing. Candidate acceptance: exact fixture PCM, malformed file refusal and no stale download; all three native browser engines and packaged Pages path must pass.


### DW-025 standalone instrument candidate
The built-in instrument uses the existing AudioEngine synth voice, four canonical parameters, explicit timed note audition (C4–C5), stop and output peak. One audition at a time; settings changes and page hide cancel outstanding sound. Local .daewaeb-instrument JSON v1 stores only validated sound parameters, bounded to 4096 bytes. No shared session, MIDI hardware, plugins, recording or automatic playback. Candidate acceptance: file roundtrip, malformed input leaves settings unchanged, native output peak and stop in three browser engines and packaged project path. Tests pending.

### DW-026 standalone built-in effects candidate
The existing rack can process a bounded mono/stereo PCM16 WAV locally via OfflineAudioContext in serial route order. EQ: 200 Hz low shelf, 1 kHz peaking Q=1, 3 kHz high shelf. Compressor: native dynamics, zero knee, exposed threshold/ratio/attack/release. Delay: dry/wet, delay time, feedback, wet stereo width (mono unaffected). Bypassed effects and unloaded host displays pass through; an entirely inactive chain preserves original bytes. Output is PCM16 at input rate/channel count/duration; tails beyond the source are cut and clipping may occur at PCM export. Explicit original/processed audio selection and download, no autoplay; rack edits invalidate results, one render in flight. Saved rack layout persists separately, no Bridge/third-party plugin integration. Native browser and unit qualification pending, broader DSP/preview acceptance remains open.

Native acceptance additionally measures EQ tone gain, sustained compressor attenuation, stereo wet width and silence. Physical device audition and live/offline parity remain unqualified. Native compressor may introduce lookahead latency; source-length export does not compensate it in this candidate.
