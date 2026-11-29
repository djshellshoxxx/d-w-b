# Plugin strategy

Status: GUI and architecture specification. **WAM 2 and WebCLAP are both requested support targets. Neither adapter, plugin compatibility, nor the CRT editor housing is implemented or qualified in the current prototype.** Settle the GUI before integration work.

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

The standalone Plugins page must audition instruments with test notes/MIDI and effects with imported audio. Its local engine owns the instances. The Effects page gives every effect its own rack slot, state, editor and ports; it must be useful for a standalone chain as well as a connected project.

In a connected studio, exactly one engine owns each shared processor. Other tool pages control that instance. Opening a close-up, moving the device or closing its editor must not instantiate another processor or reset the preset.

Separate browser pages introduce an editor boundary that still needs qualification. An arbitrary WAM editor may depend on its original module and audioNode objects; a visual shell alone does not provide remote access to them. Initially keep an unqualified custom editor in its owning document and offer host parameter controls or an explicit route to that editor. The plugin's own editor on another page requires a tested adapter-specific bridge. WebCLAP's message-oriented webview is a candidate for that separation, but its lifecycle and resource handling must also be verified. Do not clone the DSP to make a second editor appear functional.

## Qualification gates — all pending

Start with one instrument and one effect for **each** adapter, using explicit versions and suitable distribution terms. This establishes narrow compatibility, not support for every plugin in either format.

- [ ] Record source, version, build target, dependencies, assets and license.
- [ ] Prove load, audio/event routing, parameter gestures and complete disposal.
- [ ] Prove state and assets restore after project reopen; retain missing-plugin state.
- [ ] Prove editor open/close/reopen without processor reset or lost automation.
- [ ] Check resize, fixed-size layouts, pointer capture, touch, keyboard and accessibility.
- [ ] Qualify a connected editor across pages without duplicate audio ownership.
- [ ] Check browser/device performance, suspension/recovery, and owner-page closure.
- [ ] Verify clock mapping, reported delay, compensation, tails and render parity.
- [ ] Check asset serving, CORS, offline behavior, and any shared-memory/isolation requirements of the selected build and host.
- [ ] Verify plugin network behavior is consistent with the promised local-audio workflow.

No integration, browser qualification or audio testing is claimed by this document.
