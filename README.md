# dæwæb · DAW Web

<a href="https://djshellshoxxx.github.io/circuitdriftlabs/"><img src="src/cdl-mark.svg" alt="Circuit Drift Labs" width="48" height="48"></a>

A studio in your browser, built as a rack. Sequencer, synth, drums, mixer, effects, recorder, audio editor, arranger, export and two plugin hosts are units you can turn around and re-cable, and each one is also a tool page of its own. Compose a pattern, record a take, cut it into clips, run it through real WebCLAP and WAM 2 plugins, and render a WAV. Audio processing and recovery run on your device: there is no server component, no account and no upload.

**[Open DAW Web](https://djshellshoxxx.github.io/d-w-b/)** · [User guide](docs/wiki/Usage-Guide.md) · [GitHub Wiki](https://github.com/djshellshoxxx/d-w-b/wiki) · [Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/)

[![The rack front: three cabinets of units (Lightning, Bridge and Piano Roll; Mixer, Contour and the rest; Audio Editor and the WebCLAP host); the page scrolls for the others](docs/assets/bridge-rack.webp)](https://djshellshoxxx.github.io/d-w-b/bridge/)

## The rack

The home page (`/`, also `/bridge/` and `/studio/`) fills the window with cabinets of units. Each unit has a **front** (controls and live readouts) and a **rear** (jacks and cables). Turn a unit with the button on its ear, the dock's FRONT/REAR switch or the `R` key.

- **Cables are routing, not decoration.** The audio engine builds its graph from them: cut the cable from the Piano Roll's MIDI output to the Synth and the synth goes silent; patch an effect's input and it processes that signal. Drag from either end of a cable, undo and redo every edit, and use the Connections list for the same graph by keyboard or screen reader.
- **Sixteen units by default:** power, the BR-01 Bridge, Piano Roll, Synth, Drums, Mixer, Contour EQ, Press compressor, Drift delay, Monitor, Recorder, Audio Editor, Arranger, Export and the two plugin hosts. **+ Unit** in the dock adds a plugin host, a 24-point patchbay or another effect.
- **Tools open in place.** A unit's Open key shows its tool page as a close-up over the rack, with a pop-out to its own window. Every tool also works alone at its own URL.
- **One owner per session.** The first page of a named session owns the audio and the rack store (Web Locks); other pages are read-only viewers until they claim control. Nothing makes sound before your first click or key press.
- **Phones.** One cabinet, scrolling vertically, with controls reflowed to 44 px touch targets (checked with emulated touch; see the limits below).

[![The same rack turned around: jacks and the default patch cables](docs/assets/bridge-rear.webp)](docs/BRIDGE_RACK_GUI.md)

[![The Effects tool as a close-up over the rack, linked to the session: it shows the rack's own Contour, Press and Drift units](docs/assets/closeup-effects.webp)](docs/RACK_ARCHITECTURE.md)

[![The rack on a phone: one cabinet, scrolling vertically](docs/assets/phone-rack.webp)](docs/GUI_DESIGN.md)

## Plugins

The two host units, **HX-C** (WebCLAP) and **HX-W** (WAM 2), load real plugins into the rack: choose one from the bundled catalogue, or supply a plugin file or URL of the host's format (a WAM is JavaScript, so the app asks you to confirm first). A plugin is cabled like any unit (an instrument takes MIDI from the sequencer, an effect takes audio), keeps its state across reloads, and shows its own editor or an automatic parameter panel.

The catalogue is 14 named builds, each pinned by SHA-256 and verified before any byte runs: 12 WebCLAP (dæwæb Gain and Synth, Clack Gain and Polysynth, six Signalsmith Basics effects, a Signalsmith example effect and synth) and 2 WAM 2 (Burns Simple Delay and Synth-101). This is compatibility for those builds, not for every plugin in either format, and desktop `.clap`, VST3 and Audio Unit binaries cannot run in a browser. A load that fails, a stale hash or a missing build becomes a labelled placeholder that keeps the saved state. Sources, versions, hashes and licences, including the ones that are not fully verified, are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md); the host contract is [src/plugins/host-contract.md](src/plugins/host-contract.md) and the qualification status is [docs/PLUGIN_STRATEGY.md](docs/PLUGIN_STRATEGY.md).

[![A WebCLAP host unit with Signalsmith Basics Reverb loaded and its editor open](docs/assets/plugin-host.webp)](src/plugins/host-contract.md)

## Record and export in the rack

- **Recorder unit.** **Rec** arms the input, a second **Rec** records (from the microphone, or from a cable on the unit's `in` jack), **Stop** commits a take of up to 60 seconds. The take is kept in recovery and, when the session allows, added to the attached media mix as one undoable edit; otherwise the tray says why and offers a WAV download. This is plain capture: no input latency is measured or compensated, so a take is not time-aligned to what you heard (that is ROADMAP DW-050, still planned).
- **Export unit.** **Render** writes the whole rack as `<project>-rack-mix.wav` (16 bit stereo): the project played through the cables, mixer, effect units, patchbay and plugin hosts, offline. The metronome, microphone and line inputs, and the Recorder and Audio Editor units are not in the file, a plugin that cannot render offline is reported and absent, and the file is at most 120 s. Details and the measured agreement with a live capture are in [src/rack/app/README.md](src/rack/app/README.md#export-through-the-rack).

## Tool pages

Open a single tool for a quick job, or use the rack to give them one transport, one synth and one shared project.

| Workspace | What you can do |
| --- | --- |
| [Bridge (the rack)](https://djshellshoxxx.github.io/d-w-b/bridge/) | Run a shared session, adjust tempo, loop and transport, edit the synth and track controls, patch the rack, make checkpoints, restore a previous version, attach an imported media mix for single-pass playback, and download complete portable bundles or combined audio. The Studio URL also opens it. |
| [Piano Roll](https://djshellshoxxx.github.io/d-w-b/piano-roll/) | Compose an eight-beat pattern, change note length and velocity, audition the built-in synth, play the drum sequence, undo edits, save a project, or export MIDI and WAV. |
| [Mixer](https://djshellshoxxx.github.io/d-w-b/mixer/) | Adjust synth, drum and master levels. Switch between channel strips and horizontal waveform lanes with pan, mute, solo and peak meters. |
| [Imported audio mixer](https://djshellshoxxx.github.io/d-w-b/mixer/?media=1) | Import up to eight tracks, set gain and pan, mute or solo tracks, undo or redo changes, preview, and export a stereo WAV. A portable mix contains the original WAVs. |
| [Audio Editor](https://djshellshoxxx.github.io/d-w-b/audio-editor/) | Make a waveform or exact frame selection, trim, apply gain and fades, undo and redo, export the selection or full edit, and save either side of a split as an editable project. |
| [Arranger](https://djshellshoxxx.github.io/d-w-b/arranger/) | Drag waveform clips or enter exact start frames, zoom, trim, split shared sources, set per-clip gain/pan/mute/solo, undo and redo, preview, and save a portable arrangement or stereo WAV. |
| [Recorder](https://djshellshoxxx.github.io/d-w-b/recorder/) | Capture up to 60 seconds of mono/stereo audio, read the input peak, audition and download a take. Recovery keeps a completed take and a separately identified partial checkpoint when available. |
| [Instruments](https://djshellshoxxx.github.io/d-w-b/instruments/) | Play five octave ranges with the onscreen keys or computer keyboard. Change waveform, attack, release and cutoff, then save or reopen a sound preset. |
| [Effects](https://djshellshoxxx.github.io/d-w-b/effects/) | Route Contour EQ, Press compressor and Drift delay in series. Save and reopen rack presets, render a local WAV, and compare original and processed audio. This page does not host plugins; the rack does. |
| [Export](https://djshellshoxxx.github.io/d-w-b/export/) | Turn supported composition, Bridge, mix, arrangement and editor files into PCM16 WAV. Keep rendered channels or export mono from the average, left or right channel. Cancel an in-progress render. The default WAV-to-WAV path preserves a valid input byte for byte. This page renders the project alone; the Export unit renders the rack. |

![Arranger waveform lanes with clip-position and source-edit controls](docs/assets/arranger-timeline.png)

![Effects page with individual device panels and rendering controls](docs/assets/effects-rack.png)

## Make a first recording or pattern

- **Start with notes.** Open [Piano Roll](https://djshellshoxxx.github.io/d-w-b/piano-roll/), click a piano key to audition it, and click grid cells to place notes. Choose **Play**, then **Save project** for an editable copy, **Export WAV** for a rendered take, or **Export MIDI** to continue the pattern in a sequencer.
- **Start with a microphone.** Open [Recorder](https://djshellshoxxx.github.io/d-w-b/recorder/), choose an input, and press **Start recording**. Allow microphone access, press **Stop / cancel**, audition the take, and choose **Download WAV**. Open that file in Audio Editor or Arranger.
- **Start with stems.** Import short mono/stereo PCM16 WAVs of the same sample rate in [Imported audio mixer](https://djshellshoxxx.github.io/d-w-b/mixer/?media=1). Balance the tracks, preview, and use **Save portable mix** to keep the source audio and fader settings together.

## Run locally

Install Node.js 20 or later. The app uses native JavaScript modules and has no production dependencies to install.

```sh
git clone https://github.com/djshellshoxxx/d-w-b.git
cd d-w-b
npm start
```

Open [localhost:4173](http://localhost:4173/). The server listens on loopback. Set the `PORT` environment variable to choose a different port. For a hosted copy use HTTPS. The browser needs a secure context for microphone capture and Web Locks.

**Tests.** `npm test` runs the Node suite (`node --test tests/*.test.js`). The browser suites are Python Playwright scripts (`python -m pip install playwright==1.57.0`, `python -m playwright install chromium`): `scripts/browser-smoke.py` for the tool pages in Chromium, Firefox and WebKit, `scripts/pages-smoke.py` for the packaged site under `/d-w-b/`, and `scripts/rack-*-qa.py` plus `scripts/plugin-qa.py` for the rack, the plugin hosts, recording and export in Chromium. [docs/VALIDATION.md](docs/VALIDATION.md) lists what each one covers, how long it takes and how to run it on a workstation (including the Chromium fallback when the pinned build is missing). `python scripts/capture-docs.py` regenerates the screenshots above.

## Project files and recovery

**WAV** is the rendered audio. A **portable project** keeps the material you can edit later. For example, `.daewaeb-arrangement` includes clip positions and original audio, and `.daewaeb-edit` includes source audio and edit history. The rack itself exports as a `.daewaeb-rack` file (cables, positions, plugin state). Download the project file as well as the WAV if you intend to revise a take.

Audio imports accept RIFF PCM16 WAV, one or two channels, 8–48 kHz, up to 60 seconds per file. The imported mixer and Arranger also enforce a shared sample rate, an eight-track or eight-clip limit, and a combined source and decoded-sample budget. Local recovery belongs to the browser profile and origin. A downloaded backup survives clearing site data or changing computers. [Format and architecture reference](docs/wiki/Features-and-Architecture.md)

## Known limits

Read these before relying on the app. They are limits of what exists and of what has been checked, not planned features.

- **Plugins.** A hostile WebCLAP that loops forever inside `process()` blocks its audio worklet and cannot be stopped; the page survives and that context's audio stalls. A WAM you supply by URL or file is JavaScript with full page privileges (the app asks you to confirm each one; use only code you trust). A plugin you supply is not persisted: after a reload its unit is a placeholder until you choose it again. Reported plugin latency is shown, not compensated. Burns Synth-101 cannot render offline.
- **No cross-origin isolation.** GitHub Pages cannot send the headers, so `SharedArrayBuffer` is unavailable. Nothing here needs it; the plugin QA also passes on an isolated page, so enabling it later breaks nothing. There is no service worker, so the app does not run offline.
- **Page sync is trust-based.** The BroadcastChannel protocol between the rack and other pages has no per-page identity and no replay guard. Every page and script of the origin is trusted; rate and size limits only bound the cost of a misbehaving one.
- **Export unit scope.** It renders the rack mix as described above, not the microphone, the click, the Recorder or the Audio Editor, and at most 120 s. It agrees with a live capture in level, octave bands and envelope within the tolerances `scripts/rack-export-qa.py` prints, but not sample for sample: even bare sine waves correlate at only about 0.81 between a live and an offline context in the Chromium used. Studio Export WAV and the Export page render the project alone.
- **Recording.** Plain capture only, up to 60 seconds, no latency alignment. Checked with Chrome's fake media device; no physical microphone, interface or Firefox/WebKit run of the rack Recorder.
- **Mixing.** The Mixer has two aux send/return pairs that exist as cabling only. Automation lanes, bus or group channels, per-channel send levels and routing stored in project files are not built (ROADMAP DW-051).
- **Licences.** Two shipped plugin sets (the Burns WAMs and the WAM SDK) have no LICENSE file upstream, and some code inside prebuilt plugin binaries has no published notice. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for the list and for how to withdraw a plugin.
- **Verification.** The rack and plugin suites run in Chromium; Firefox and WebKit run the tool-page smoke suites, and Firefox ran the plugin suite with 8 checks skipped. Nothing was run on a physical touch device, with a screen reader, on a phone's safe areas or with real input hardware. Emulated touch is not touch hardware.

## Architecture and verification

Each tool has a real directory entry page. The rack page (`src/rack/`) is portable ES modules with pure cores (`src/rack/core/`: geometry, patch graph, rack state, commands and undo) separate from the DOM (`ui/`, `devices/`) and from Web Audio (`audio/`), and a thin app layer (`src/rack/app/`) that owns the DOM, timers and the browser. Shared modules in `src/core/` handle WAV decoding and rendering, composition commands, scheduling, portable formats and storage. Connected tools send commands to Bridge using BroadcastChannel; Web Locks elect the session owner. The Recorder uses an AudioWorklet, and Effects and Export render through OfflineAudioContext. Plugin hosting is in `src/plugins/`. Native commercial DAW project import and aligned overdubbing remain roadmap items.

The qualification workflow runs the Node suite, the tool-page journeys in Chromium, Firefox and WebKit, nine Chromium rack QA legs (UI kit, device fronts, device fronts with audio, rack page with sync, plugins, fuzz with recording, export parity, and the real plugins in the live rack, plain and under the Pages path), and a staged copy of the site under the GitHub Pages project path. Publication to Pages is a deliberate manual run, never a side effect of a push.

[Rack architecture](docs/RACK_ARCHITECTURE.md) · [Rack page layer](src/rack/app/README.md) · [Tool contracts](docs/TOOLS.md) · [Installation and testing](docs/wiki/Installation-and-Setup.md) · [Troubleshooting](docs/wiki/Troubleshooting-and-FAQ.md) · [Qualification runs](https://github.com/djshellshoxxx/d-w-b/actions/workflows/qualification.yml) · [Validation](docs/VALIDATION.md) · [Deployment](docs/PAGES_DEPLOYMENT.md) · [Roadmap](docs/ROADMAP.md)

## Licences

dæwæb's own code is [MIT](LICENSE). The bundled plugins and the libraries they need are third-party works under their own licences (MIT, MIT OR Apache-2.0, BSL-1.0, MPL-2.0 for one SDK component), unmodified and listed with their sources in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md), which also ships with the site.
