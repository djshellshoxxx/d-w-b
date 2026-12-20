# dæwæb · DAW Web

<a href="https://djshellshoxxx.github.io/circuitdriftlabs/"><img src="src/cdl-mark.svg" alt="Circuit Drift Labs" width="48" height="48"></a>

Compose a pattern, record a take, cut it into clips, and render a WAV in your browser. Open a single tool for a quick edit, or use the **Bridge** rack to give Piano Roll and Mixer one transport, one synth, and one shared project. Audio processing and recovery run on your device.

**[Open DAW Web](https://djshellshoxxx.github.io/d-w-b/)** · [User guide](docs/wiki/Usage-Guide.md) · [GitHub Wiki](https://github.com/djshellshoxxx/d-w-b/wiki) · [Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/)

[![The Bridge rack with transport, project controls, and workspace modules](docs/assets/bridge-rack.png)](https://djshellshoxxx.github.io/d-w-b/bridge/)

## Make a first recording or pattern

- **Start with notes.** Open [Piano Roll](https://djshellshoxxx.github.io/d-w-b/piano-roll/), click a piano key to audition it, and click grid cells to place notes. Choose **Play**, then **Save project** for an editable copy, **Export WAV** for a rendered take, or **Export MIDI** to continue the pattern in a sequencer.
- **Start with a microphone.** Open [Recorder](https://djshellshoxxx.github.io/d-w-b/recorder/), choose an input, and press **Start recording**. Allow microphone access, press **Stop / cancel**, audition the take, and choose **Download WAV**. Open that file in Audio Editor or Arranger.
- **Start with stems.** Import short mono/stereo PCM16 WAVs of the same sample rate in [Imported audio mixer](https://djshellshoxxx.github.io/d-w-b/mixer/?media=1). Balance the tracks, preview, and use **Save portable mix** to keep the source audio and fader settings together.

## Workspaces

| Workspace | What you can do |
| --- | --- |
| [Bridge](https://djshellshoxxx.github.io/d-w-b/bridge/) | Run a shared session, adjust tempo, loop and transport, edit the synth and track controls, make checkpoints, restore a previous version, attach an imported mix for one-pass or looped playback, adjust its stems, and download complete portable bundles or combined audio. The Studio URL also opens Bridge. |
| [Piano Roll](https://djshellshoxxx.github.io/d-w-b/piano-roll/) | Compose an eight-beat pattern, change note length and velocity, audition the built-in synth, play the drum sequence, undo edits, save a project, or export MIDI and WAV. |
| [Mixer](https://djshellshoxxx.github.io/d-w-b/mixer/) | Adjust synth, drum and master levels. Switch between channel strips and horizontal waveform lanes with pan, mute, solo and peak meters. When connected, adjust Bridge's attached stems with gain, pan, mute, solo and a media submix level; changes stop playback at zero. |
| [Imported audio mixer](https://djshellshoxxx.github.io/d-w-b/mixer/?media=1) | Import up to eight tracks, set gain and pan, mute or solo tracks, undo or redo changes, preview, and export a stereo WAV. A portable mix contains the original WAVs. |
| [Audio Editor](https://djshellshoxxx.github.io/d-w-b/audio-editor/) | Make a waveform or exact frame selection, trim, apply gain and fades, undo and redo, export the selection or full edit, and save either side of a split as an editable project. |
| [Arranger](https://djshellshoxxx.github.io/d-w-b/arranger/) | Drag waveform clips or enter exact start frames, zoom, trim, split shared sources, set per-clip gain/pan/mute/solo, undo and redo, preview, and save a portable arrangement or stereo WAV. |
| [Recorder](https://djshellshoxxx.github.io/d-w-b/recorder/) | Capture up to 60 seconds of mono/stereo audio, read the input peak, audition and download a take. Recovery keeps a completed take and a separately identified partial checkpoint when available. |
| [Instruments](https://djshellshoxxx.github.io/d-w-b/instruments/) | Play five octave ranges with the onscreen keys or computer keyboard. Change waveform, attack, release and cutoff, then save or reopen a sound preset. |
| [Effects](https://djshellshoxxx.github.io/d-w-b/effects/) | Route Contour EQ, Press compressor and Drift delay in series. Save and reopen rack presets, render a local WAV, and compare original and processed audio. |
| [Export](https://djshellshoxxx.github.io/d-w-b/export/) | Turn supported composition, Bridge, mix, arrangement and editor files into PCM16 WAV. Keep rendered channels or export mono from the average, left or right channel. Cancel an in-progress render. The default WAV-to-WAV path preserves a valid input byte for byte. |

![Arranger waveform lanes with clip-position and source-edit controls](docs/assets/arranger-timeline.png)

![Effects rack with individual device panels and rendering controls](docs/assets/effects-rack.png)

## Run locally

Install Node.js 20 or later. The app uses native JavaScript modules and has no production dependencies to install.

```sh
git clone https://github.com/djshellshoxxx/d-w-b.git
cd d-w-b
npm start
```

Open [localhost:4173](http://localhost:4173/). The server listens on loopback. Set the `PORT` environment variable to choose a different port. For a hosted copy use HTTPS. The browser needs a secure context for microphone capture and Web Locks.

## Project files and recovery

**WAV** is the rendered audio. A **portable project** keeps the material you can edit later. For example, `.daewaeb-arrangement` includes clip positions and original audio, and `.daewaeb-edit` includes source audio and edit history. Download the project file as well as the WAV if you intend to revise a take.

Audio imports accept RIFF PCM16 WAV, one or two channels, 8–48 kHz, up to 60 seconds per file. The imported mixer and Arranger also enforce a shared sample rate, an eight-track or eight-clip limit, and a combined source and decoded-sample budget. Local recovery belongs to the browser profile and origin. A downloaded backup survives clearing site data or changing computers. [Format and architecture reference](docs/wiki/Features-and-Architecture.md)

## Architecture and verification

Each tool has a real directory entry page. Shared modules in `src/core/` handle WAV decoding and rendering, composition commands, scheduling, portable formats and storage. Connected tools send commands to Bridge using BroadcastChannel. Web Locks elect the session owner. Recorder uses an AudioWorklet, and Effects renders through OfflineAudioContext. WebCLAP and WAM 2 rack displays reserve space for planned plugin hosts. Third-party plugin loading, native commercial DAW project import, and aligned overdubbing remain roadmap items.

Connected transport uses session protocol v3: Pause, Stop and Panic bypass the ordinary request queue; a canceled or expired Play/Preview intention must be requested again explicitly. After updating, reload the Bridge and all connected tools together before reconnecting. A v2 tab cannot safely join a v3 session. If a disconnected tool or an unresponsive browser cannot deliver a cancellation, stop playback at the Bridge owner; this is not a hard real-time emergency-stop guarantee.

Run `npm test` for the Node suite. The qualification workflow also runs Playwright journeys in Chromium, Firefox and WebKit, then tests a staged copy under the GitHub Pages project path. Hardware microphone behavior and physical touch-device acceptance require separate checks.

[Installation and testing](docs/wiki/Installation-and-Setup.md) · [Troubleshooting](docs/wiki/Troubleshooting-and-FAQ.md) · [Qualification runs](https://github.com/djshellshoxxx/d-w-b/actions/workflows/qualification.yml) · [Deployment](docs/PAGES_DEPLOYMENT.md) · [Roadmap](docs/ROADMAP.md) · [MIT license](LICENSE)
