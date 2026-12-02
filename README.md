# dæwæb

<a href="https://djshellshoxxx.github.io/circuitdriftlabs/"><img src="assets/cdl-mark.svg" alt="Circuit Drift Labs" width="48" height="48"></a>

[Explore Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/) · [Project index](https://djshellshoxxx.github.io/circuitdriftlabs/#projects)

**DAW Web — independent audio tools that work together as a browser DAW.**

Display name: **dæwæb**. Also known as **DAW Web**. Repository slug: `daewaeb`.

## Status

GUI design is the current priority. The repository includes initial Bridge, Piano Roll and Mixer prototypes, a standalone Effects layout preview, shared audio/project modules, and the product roadmap. These drafts have not completed browser integration or visual qualification and are not a full DAW. Plugin hosting and external-audio channels are not implemented.

Read [GUI design direction](docs/GUI_DESIGN.md) for the screen plan: Bridge control centre, Phrase Canvas sequencer, vertical/horizontal mixer, and Arranger / Song view as the next design.

The approved visual direction is a realistic Reason-like rack with original devices and FL Studio as the functionality reference. Bridge now uses a physical master controller, a cabled patchbay and individual illuminated tool units. Every animated or strongly visual workspace belongs inside a rack-mounted screen. Effects have separate movable rack slots; WebCLAP and WAM 2 have dedicated CRT host housings with integration still planned. See the [Bridge rack design](docs/BRIDGE_RACK_GUI.md), [screen and CRT specification](docs/PLUGIN_CRT_SPEC.md), [mixer capability targets](docs/MIXER_CAPABILITIES.md), and [rack movement and routing](docs/RACK_INTERACTIONS.md).

## Run the draft

Requires Node.js 20 or later; no production packages need installing.

```sh
npm start
```

Open `http://localhost:4173/bridge/`, `/mixer/`, `/piano-roll/`, `/audio-editor/`, or `/effects/`. Connected pages need the same origin, Web Locks and BroadcastChannel. Use HTTPS for hosted use. The Mixer includes a separate standalone imported audio mode at `/mixer/?media=1` with local PCM16 WAV import, controls, preview, portable mix save/open and WAV export. Automatic local media recovery retains current and previous snapshots and detects conflicting tab writes. Keep a separate portable backup; shared Bridge media integration remains pending. The built-in mixer starts with traditional strips and offers horizontal waveform lanes for the built-in synth/drum tracks. Effects supports saved local layouts and a candidate offline built-in EQ/compressor/delay WAV rendering workflow; it does not connect to Bridge or host plugins.

`npm test` runs project-validation, audio-scheduler, connection-state and workspace-navigation unit tests. Native IndexedDB browser checks are provided in `tests/persistence.browser.js`. The optional `scripts/browser-smoke.py` runner and `.github/workflows/qualification.yml` are prepared for Chromium, Firefox and WebKit; see [validation](docs/VALIDATION.md) for commands and limitations. Hosted Chromium, Firefox and WebKit regression checks are active; full visual and physical-device acceptance remains pending.

## Independent tools, connected Studio

Every aspect has its own page and a useful standalone workflow. Users can open the mixer, piano roll, editor, or recorder directly without first opening the Studio. Each tool provides the inputs, controls, preview/playback, and saving or export needed to complete its task.

The optional **Bridge** connects tools to one project, transport, audio engine and edit history. This is the control centre previously called Studio. Shared modules keep behavior consistent across standalone and connected operation.

| Planned page | Standalone purpose |
| --- | --- |
| `/mixer/` | Import several audio files, mix them, and export the result |
| `/piano-roll/` | Compose and hear notes with an included instrument; save/export the composition |
| `/audio-editor/` | Open, select, edit, preview, and export audio |
| `/arranger/` | Arrange imported clips on a timeline and save/export the arrangement |
| `/recorder/` | Select an input, record, audition, and download a take |
| `/instruments/` | Play an included instrument and save its sound settings |
| `/effects/` | Process audio through an effect chain and export the result |
| `/export/` | Open supported audio or project files and render/download the desired output |
| `/plugins/` | Load and audition a compatible plugin with test audio or notes |
| `/bridge/` (`/studio/` alias) | Create and coordinate a shared production session |

Most entries remain target workflows. Bridge, Piano Roll and the two-track built-in Mixer have audio/project prototypes. Effects has a GUI layout preview. The remaining Bridge slots are dark and labeled Planned; a title or placeholder does not satisfy a tool's functionality requirement.

## Principles

- Process audio locally on the user's device.
- Target static website hosting for the browser edition.
- Give every tool a directly accessible, independently usable page.
- Reuse shared media, project, audio, storage, and plugin modules.
- Preserve original media through nondestructive editing.
- Provide portable project export alongside browser autosave.
- Qualify desktop and touch workflows with actual browser/device evidence.
- Target both WAM 2 and WebCLAP through separate adapters, qualifying specific plugin builds before claiming support.
- Keep native VST3/CLAP hosting an optional future component.

The standalone audio editor supports bounded PCM16 WAV import, waveform selection, nondestructive trim, undo/redo, selection preview and sample-exact edited WAV export. The portable `.daewaeb-edit` format preserves original WAV bytes and undo/redo history. Editor recovery adds local current/previous snapshots and rejects stale writers (hosted three-engine qualification). Keep separate portable backups. Bounded selection gain and linear fades use a backward-readable V2 project format (hosted qualification). Selection WAV export and independently saved left/right portable projects retain original WAV and undo ancestry (hosted qualification). Responsive editor controls, keyboard interaction and cancellation passed hosted three-engine qualification. Timeline clip splitting and Bridge attachment remain planned.

The standalone recorder at `/recorder/` uses explicit microphone permission, bounded mono/stereo AudioWorklet capture, silent live output, input peak display, take audition and PCM16 WAV download. Native browser synthetic-input qualification passed. Finalized-take local recovery preserves exact WAV bytes, retains a previous valid snapshot and rejects stale writers (hosted three-engine qualification). Active-recording crash recovery and physical hardware remain unqualified.

The standalone Arranger candidate at `/arranger/` imports up to eight common-rate PCM16 WAV clips, positions each by exact sample frame within a 60-second timeline, previews and exports the stereo mix, and saves/opens a media-inclusive portable arrangement. Browser qualification, local automatic recovery, clip trimming, history and Bridge attachment remain pending.

## Future implementation checkpoint

After GUI decisions, qualify the prototypes in real browsers. The standalone imported-audio mixer now has hosted regression evidence for two-file import, mixing, preview, media-inclusive save/reopen, recovery and export. Desktop/mobile ergonomics, physical audio-device testing and shared media routing remain follow-up acceptance items.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Standalone tool contracts](docs/TOOLS.md)
- [Roadmap and task ledger](docs/ROADMAP.md)
- [Plugin strategy](docs/PLUGIN_STRATEGY.md)
- [Contributing](CONTRIBUTING.md)
- [Gated GitHub Pages deployment](docs/PAGES_DEPLOYMENT.md)

## Related work

WebSoundEdit remains separate. Reuse of its editor or DSP will follow a deliberate review of interfaces, dependencies, licensing, and existing behavior. No WebSoundEdit source has been copied into this initialization.

## Licensing

The repository contains an [MIT license](LICENSE). Review the licenses of any third-party code, plugins, models, or assets before including them.

The standalone Arranger (`/arranger/`) supports bounded PCM16 WAV clips, sample-frame timeline offsets, preview, portable `.daewaeb-arrangement` backup and stereo WAV export. The recovery candidate adds separate local current/previous snapshots and conflict detection. Storage denial or conflict leaves manual downloads available; keep an independent backup. Shared Bridge attachment, clip trimming and undo/redo remain future work.

The standalone Export workspace (`/export/`) renders supported local dæwæb composition, Bridge, media mix, arrangement and editor project files to PCM16 WAV using the existing renderers. Valid mono/stereo PCM16 WAV inputs are copied unchanged. Select a file, render, then explicitly download; no session adoption or recovery writes. Hosted three-engine qualification passed. This does not add foreign DAW formats or live media support.

The standalone Instruments workspace (`/instruments/`) auditions the existing built-in synth, exposes its sound parameters and saves/reopens local instrument presets. Hosted three-engine qualification passed; no plugin or hardware MIDI support.
