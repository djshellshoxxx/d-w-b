# Plugin strategy

Both adapters are implemented. The rack's two plugin host units (HX-C for WebCLAP, HX-W for WAM 2) load the bundled catalogue in `src/plugins/registry.json`, and the host code lives in `src/plugins/` (contract: `src/plugins/host-contract.md`). The standalone Effects page still only shows empty CRT housings for the two formats; it does not host plugins. The qualification gates below define what a supported plugin build must pass, and the status section at the end says which ones the named builds have actually passed.

## Two adapters, one rack

Each supported plugin appears as an individually addressable rack device. The shared shell supplies the instance name, format badge, preset actions, connection state, bypass, editor controls and routing entry points. The adapter supplies the actual processor and editor. See [CRT and screen specification](PLUGIN_CRT_SPEC.md) and [rack interactions](RACK_INTERACTIONS.md).

| Adapter target | Actual hosting boundary | Editor boundary |
| --- | --- | --- |
| WAM 2 | Initialize the selected SDK's WamEnv and WamGroup; instantiate a compatible module and connect its audioNode. | Mount the Element returned by createGui; use destroyGui when retiring that editor. |
| WebCLAP / WCLAP | Load a compatible CLAP WebAssembly build through a real WCLAP host and AudioWorklet wrapper. | Negotiate the draft webview extension and its resource/message interface; use supported CLAP GUI sizing/lifecycle methods. |

These are distinct integrations. A common bezel does not translate plugin formats, create browser support for a native binary, or make presets interchangeable. The WAM lifecycle comes from the [WAM API](https://github.com/webaudiomodules/api); the reference WebCLAP browser host demonstrates its [AudioWorklet-based processor boundary](https://github.com/WebCLAP/browser-test-host). Editor details are specified in the linked CRT document.

## Supported builds

WebCLAP exports the CLAP API from WebAssembly. Ordinary desktop .clap, VST3 and Audio Unit binaries are not browser modules. A deliberate source build/port or a separate native host would be another project. The WebCLAP native bridge runs WCLAPs inside native DAWs; it does not turn desktop plugin binaries into browser plugins. Pin the chosen toolchain, host revision and plugin assets rather than advertising universal CLAP compatibility. [WebCLAP format and projects](https://github.com/WebCLAP)

A plugin's descriptor and successfully tested capabilities determine the ports, parameter controls and editor choices shown. Unsupported capabilities remain unavailable with a specific explanation. A parameter-based editor can be offered when the adapter exposes the required information but a custom editor is absent. Never replace a missing editor with an image that appears interactive.

## Shared host contract

The proposed internal contract covers identity/version, assets, processor lifetime, audio/event ports, parameter IDs, automation, transport, state, delay reporting and editor lifetime. Keep format-specific opaque state intact behind that contract.

WAM state uses getState/setState. Timed automation uses scheduleEvents against AudioContext.currentTime; immediate main-thread parameter setters are not the timing mechanism. getCompensationDelay is a developer-provided hint in samples, not a host measurement. [WAM API](https://github.com/webaudiomodules/api)

CLAP state uses streams through its state extension. Its latency extension reports samples and constrains latency changes to activation; a change may require a restart. The adapter must honor these contracts rather than treating every plugin as a zero-delay AudioNode. [CLAP state](https://github.com/free-audio/clap/blob/main/include/clap/ext/state.h) · [CLAP latency](https://github.com/free-audio/clap/blob/main/include/clap/ext/latency.h)

Design requirements for either adapter:

- Map automation and musical events to the engine's audio timeline. Editor messages and Bridge heartbeats do not serve as the audio clock.
- Store adapter type, stable plugin/instance IDs, module version and asset identity alongside opaque state. Keep routing, automation references and rack layout in host-owned project data.
- Preserve unavailable-plugin state and references in a labeled placeholder. Offer deliberate replacement without silently discarding the original data.
- Distinguish editor close, bypass, power/suspension, disconnection and instance removal. Each has its own consequence and undo behavior.
- Keep reported processor delay, measured system latency and display refresh time separately labeled. Qualify compensation and offline rendering before exposing them as working features.

## Standalone and connected tools

A standalone Plugins page that auditions instruments with test notes/MIDI and effects with imported audio was specified and is not built; the rack's HX-C and HX-W units do that job today (Audition key or a MIDI cable for instruments, an audio cable for effects), and the page that owns the audio session owns the instances. The Effects page gives every effect its own rack slot, state, editor and ports; it must be useful for a standalone chain as well as a connected project.

In a connected studio, exactly one engine owns each shared processor. Other tool pages control that instance. Opening a close-up, moving the device or closing its editor must not instantiate another processor or reset the preset.

Separate browser pages introduce an editor boundary that still needs qualification. An arbitrary WAM editor may depend on its original module and audioNode objects; a visual shell alone does not provide remote access to them. Initially keep an unqualified custom editor in its owning document and offer host parameter controls or an explicit route to that editor. The plugin's own editor on another page requires a tested adapter-specific bridge. WebCLAP's message-oriented webview is a candidate for that separation, but its lifecycle and resource handling must also be verified. Do not clone the DSP to make a second editor appear functional.

## Qualification gates and what the named builds have passed

The catalogue is the set of named builds: 12 loadable WebCLAP builds (dæwæb Gain and Synth; Clack Gain and Polysynth; six Signalsmith Basics effects; the Signalsmith example effect and synth) and 2 WAM 2 builds (Burns Simple Delay and Synth-101). Two more Signalsmith note-only entries are registered `unsupported` because they have no audio port. This establishes compatibility for those builds, not for every plugin in either format. Sources, versions, hashes and licences are in [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).

Evidence: `scripts/plugin-qa.py --mode all` (every build through the real rack runtime in Chromium, served plain, under `/d-w-b/` and cross-origin isolated), `scripts/rack-integration-qa.py` (the hosts inside the live rack: real pointer cabling, measured audio, reload, undo, corrupted assets, user plugins, 20 load/unload cycles per host), `scripts/rack-export-qa.py` (a plugin inside the offline rack render) and `tests/plugin-*.test.js`. Numbers and dates are in [VALIDATION.md](VALIDATION.md) and [PLUGIN_HOST_RESEARCH.md](PLUGIN_HOST_RESEARCH.md) section 13.

- [x] Record source, version, build target, dependencies, assets and license. Done per build; five embedded-code items are flagged UNVERIFIED in the notices (the licence texts of wasi-libc, libc++, the Rust standard library and two minified helper scripts are not published with the prebuilt files).
- [x] Prove load, audio/event routing, parameter gestures and complete disposal. Measured in Chromium (gain to the dB, instruments sounding only while their MIDI cable is patched, 20 load/unload cycles with no retained nodes). Firefox 144 ran plugin-qa with 8 checks skipped (no audio sink); WebKit was not run for plugins.
- [x] Prove state and assets restore after project reopen; retain missing-plugin state. A reload restores plugin, cabling and state; a tampered asset, a stale hash or a missing build becomes a labelled placeholder that keeps the saved state. Plugins the user brought by URL or file are not restorable from a saved rack (only a hash of the address or bytes is kept).
- [x] Prove editor open/close/reopen without processor reset or lost automation. Measured for four builds (WebView, WAM and parameter-panel editors): the same processor node keeps rendering through close and reopen.
- [ ] Check resize, fixed-size layouts, pointer capture, touch, keyboard and accessibility of plugin editors. The automatic parameter panel and the host faceplates are covered by the rack's keyboard and axe checks; a plugin's own editor (third-party code) is not, and no physical touch device was used.
- [ ] Qualify a connected editor across pages without duplicate audio ownership. Not built: a plugin's editor lives in the page that owns the audio, and no second page shows it.
- [ ] Check browser/device performance, suspension/recovery and owner-page closure for plugins. Owner hand-over and reload are tested for the rack; plugin behaviour across a device-level suspension and sustained performance on real hardware are not.
- [x] Verify clock mapping, reported delay, tails and render parity (compensation excluded). Timestamped automation lands on the stamped sample at 128 to 4096 frame blocks; reported latency is read and shown on the faceplate but **not compensated** by the rack; the rack export agrees with a live capture within the tolerances printed by `rack-export-qa.py`, and a build that cannot render offline (Burns Synth-101) is reported by the export instead of being dropped silently.
- [x] Check asset serving, CORS and isolation. Served plain, under the Pages prefix and cross-origin isolated with the same result; cross-origin isolation is not needed and Pages cannot set it. There is no service worker, so the app does not run offline.
- [x] Verify plugin network behavior is consistent with the promised local-audio workflow. Bundled builds and WCLAP files run without network imports (the module is scanned and its WASI imports are no-I/O stubs); a WCLAP editor is a sandboxed iframe with no network. A WAM the user supplies runs arbitrary JavaScript with full page privileges and is loaded only after an explicit confirmation.

Known limits of hosting are listed in `src/plugins/host-contract.md` ("Known limits") and summarised in the README.
