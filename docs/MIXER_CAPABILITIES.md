# Mixer capability and interface target

**Status: GUI design specification.** No runtime changes or new verification are claimed. The matrices translate the requested FL Studio mixer functionality into dæwæb controls, with Reason-like physical rack and cable presentation.

Each tool remains independently useful. The Mixer target includes importing audio/stems, processing, mixing and export without an open Bridge. Connected Studio mode is optional.

## Four coordinated surfaces

| Surface | Design purpose |
| --- | --- |
| **Console** | Vertical strips, tactile faders, readable scales, meters, compact inserts and sends; a distinct persistent Master. |
| **Waveform** | Horizontal channel rows sharing a ruler and the same mixer controls; label source/pre-fader/processed waveforms. |
| **Rear routing** | Rack back panels, labeled sockets and curved cables showing direction, endpoints and signal type. |
| **Inspector** | Selected-channel inserts, EQ, recording, routing, timing, automation and presets; movable left/right or expanded on mobile. |

Views share channel identities, selection and one routing graph. Switching views preserves playback and settings. Devices are movable, removable and reroutable under [RACK_INTERACTIONS.md](RACK_INTERACTIONS.md). Spatial movement must not silently change processing order or connections. Cables represent actual routes.

**Status key:** **Partial** means a limited unqualified prototype; **Target** means design coverage awaiting implementation; **Conditional** means browser/device/plugin support must be established before enabling the control.

The existing draft has two built-in synthesized tracks, basic gain/pan/mute/solo/master controls, synthesized waveforms/meters, project data and bounded WAV export. General inserts, imported audio, buses, sends, recording and compensation remain unestablished. See [GUI_DESIGN.md](GUI_DESIGN.md) and [BRIDGE_IMPLEMENTATION.md](BRIDGE_IMPLEMENTATION.md); this is not a new runtime audit.

## A. Channel controls and integrated processing

| ID / capability | Status | Surface | Acceptance target | Source |
| --- | --- | --- | --- | --- |
| A1 Channels and master | Partial | Console; Waveform | Stable identities through reorder/routing; a distinguishable master. | [Mixer][mixer] |
| A2 Level/pan | Partial | Console; Waveform; Inspector | dB readouts, fine adjustment and numeric entry; distinguish pan from balance. | [Levels][levels]; [Stereo][stereo] |
| A3 Gain stages | Target | Inspector; Rear routing | Identify source/pre-insert gain separately from the post-effect fader. | [Mixer][mixer] |
| A4 Stereo/polarity | Target | Console; Inspector | Width/mono, polarity inversion and left/right swap; separate advanced channel mixing. | [Mixer][mixer]; [Stereo][stereo] |
| A5 Mute/solo | Partial | Console; Waveform | Exclusive/multiple and routing-aware solo; state locks, unmute-all, prior-state restoration. | [Mixer][mixer]; [Menu][menu] |
| A6 Meter/waveform modes | Partial | Console; Waveform | Stereo levels and meaningful peaks; explicit waveform measurement point; unavailable data labeled. | [Mixer][mixer]; [Levels][levels] |
| A7 Integrated EQ | Target | Inspector | Low shelf, peaking mid, high shelf; frequency/gain/bandwidth; show placement after inserts. | [Properties][properties] |
| A8 Monitor versus printed level | Target | Master; Inspector | Separate listening volume from render level; distinguish processor/output overload from internal headroom. | [Levels][levels] |
| A9 Selected-channel utility | Target | Inspector; Rear routing | Follow selection for analysis/capture; show processing that changes heard or recorded audio. | [Mixer][mixer]; [Logger][tools] |

## B. Effects and reusable processing

| ID / capability | Status | Surface | Acceptance target | Source |
| --- | --- | --- | --- | --- |
| B1 Ordered inserts | Target | Console; Inspector | Ten-slot reference workflow: add, replace, remove, reorder, open. | [Effects][effects] |
| B2 Bypass/comparison | Target | Console; Inspector | Slot/chain bypass, effect solo and state locking; bypass is distinct from channel mute. | [Effects][effects]; [Mixer][mixer] |
| B3 Wet/dry | Target | Inspector; Rear routing | Mix percentage; delay-compensated dry/wet recombination; preserve this in rack conversions. | [PDC history][history]; [Patcher][patcher] |
| B4 Presets/A-B | Target | Inspector | Browse/save/copy compatible presets, favorites, spare-state comparison; supported randomize/blend. | [Wrapper][wrapper] |
| B5 Sub-racks | Target | Rear routing; Inspector | Convert an effect/chain while retaining order, bypass and mix; parallel paths and macros. | [Patcher][patcher] |
| B6 Plugin editors | Conditional | Inspector; window | Closing controls preserves processing; show supported I/O, parameters, state and formats. | [Wrapper][wrapper] |
| B7 Processing policies | Conditional | Inspector | Truthful activity; per-device suspension/threading controls that preserve tails and timing. | [Wrapper][wrapper]; [Audio][audio] |

Equivalent mixer operations do not automatically include proprietary Image-Line processors, project files or preset formats.

## C. Routing, buses, sends and sidechains

| ID / capability | Status | Surface | Acceptance target | Source |
| --- | --- | --- | --- | --- |
| C1 Sends/fan-out | Target | Console; Rear routing | Show destination, level, enable state and default post-fader tap. | [Send][send] |
| C2 Route-only | Target | Rear routing; Inspector | Explicitly replace or retain the master route; reveal duplicate audible paths. | [Menu][menu] |
| C3 Pre-fader/insert taps | Target | Rear routing; Inspector | Named tap points, destination, send pan/level and through-signal behavior. | [Send][send] |
| C4 Sidechain | Target | Rear routing; Inspector | Dedicated detector sockets; distinguish audible, detector-only and combined feeds. | [Mixer][mixer] |
| C5 Submix/batch routing | Target | Console; Rear routing | Create buses from selection; one-to-many and many-to-one assignment. | [Menu][menu] |
| C6 Plugin ports | Conditional | Rear routing; Inspector | Supported audio/event/parameter ports, multi-output mapping and compatible destinations. | [Patcher][patcher]; [Wrapper][wrapper] |
| C7 Connection editing | Target | Rear routing | Reconnect/remove/mute/inspect/undo; reject unsupported cycles; provide a readable connection list. | [Send][send]; [Patcher][patcher] |
| C8 Source associations | Target | Inspector; Rear routing | Explicit source assignment, optional arranger binding and navigation to the source. | [Playlist][playlist] |
| C9 Hardware/cue paths | Conditional | Rear routing; Inspector | Available output ports, separate cue mixes and parallel internal/external paths only when supported. | [Audio][audio] |

**Visual proposal:** socket shapes/text distinguish audio, detector, event and control. Color reinforces the distinction. Cable inspection shows source, destination, tap and level. Highlight selected routes, collapse unrelated wiring, and retain keyboard/touch alternatives. These are dæwæb proposals, not descriptions of another product.

## D. Recording, capture and output

| ID / capability | Status | Surface | Acceptance target | Source |
| --- | --- | --- | --- | --- |
| D1 Input assignment | Conditional | Inspector; Rear routing | Select exposed mono/stereo inputs; map several inputs across channels. | [Recording][recording] |
| D2 Recording arm | Target | Console; Waveform | Arm one/many channels, name recordings and identify take destinations independently of monitoring. | [Recording][recording] |
| D3 Pickup point | Target | Inspector; Rear routing | External-only, combined inputs, after inserts, EQ, level/pan or mute; highlight the active tap. | [Properties][properties] |
| D4 Monitoring | Conditional | Console; Inspector | Off/When armed/On; external levels visible independently of audible monitoring. | [Properties][properties]; [Recording][recording] |
| D5 Recording workflow | Target | Inspector; Recorder link | Auto-unarm, clip placement/naming, grouped loop takes and supported bit depths. | [Recording][recording] |
| D6 Capture/editor handoff | Target | Inspector; Waveform | Internal capture, editor handoff and optional bounded rolling log; explicit buffer management. | [Logger][tools]; [Recording][recording] |
| D7 Channel render | Target | Inspector; Export link | Render selected/armed channels and freeze supported sources; identify resulting files/clips. | [Recording][recording]; [Export][export] |
| D8 Mix/stem export | Partial | Master; Export link | Range/tails/format/quality, insert/master inclusion and leading PDC-silence policy. | [Export][export] |

## E. Timing and latency

| ID / capability | Status | Surface | Acceptance target | Source |
| --- | --- | --- | --- | --- |
| E1 Automatic PDC | Target | Inspector; Console indicator | Report delay/compensation; update across plugin and routing changes, including sends. | [Properties][properties]; [PDC history][history] |
| E2 Manual offsets | Target | Inspector | Samples/ms/beats, reset/copy-from-track; separate manual and automatic values. | [Properties][properties] |
| E3 Recording alignment | Conditional | Inspector | Separate input correction from track delay; identify correction direction and later calibration. | [Properties][properties]; [Recording][recording] |
| E4 Automation/metronome alignment | Target | Inspector; settings | Defined delayed-chain policy and visible unsupported compensation combinations. | [Menu][menu]; [PDC history][history] |
| E5 Diagnostics | Conditional | Inspector | Reported/measured/unavailable latency and buffers; supported per-plugin corrections. | [Audio][audio]; [Wrapper][wrapper] |

## F. Automation and controllers

| ID / capability | Status | Surface | Acceptance target | Source |
| --- | --- | --- | --- | --- |
| F1 Automation | Target | Controls; Inspector | Create/edit automation, record movements, locate targets; show initialization/manual-override states. | [Controllers][controllers]; [Tools][tools] |
| F2 Values/discovery | Target | Inspector; control menu | Typed values, copy/paste/reset, parameter search and last-touched targeting. | [Toolbar][toolbar]; [Wrapper][wrapper] |
| F3 Learning/multilink | Conditional | Inspector | Learn/sequential assignment, skip/jump, device/channel identification and conflict handling. | [Controllers][controllers] |
| F4 Mapping scope | Target | Inspector | Project versus reusable/focus mappings; priority, inversion/scaling and smoothing. | [Controllers][controllers] |
| F5 Internal macros | Target | Inspector; Rear routing | Internal controller-to-parameter connections, labeled separately from audio. | [Patcher][patcher]; [Controllers][controllers] |

## G. Organization and presentation

| ID / capability | Status | Surface | Acceptance target | Source |
| --- | --- | --- | --- | --- |
| G1 Multiple selection | Target | Console; Waveform | Select without moving faders; show count/primary target; preserve wiring during reorder. | [Mixer][mixer] |
| G2 Identity/grouping | Target | Console; Waveform; Inspector | Names/colors/icons/separators; distinguish visual groups from buses. | [Menu][menu] |
| G3 Channel lifecycle | Target | Console; Inspector | Add one/many/from-state, delete, separate processing/routing resets, unused-channel cleanup. | [Menu][menu] |
| G4 Channel presets | Target | Inspector | Save/load/duplicate compatible channel state; distinguish it from audio and projects. | [Menu][menu] |
| G5 Density/docks | Target | Console; Inspector | Compact/expanded strips, labels, fixed edge docks, scrolling center, adjustable meter/fader regions. | [Mixer][mixer] |
| G6 Visibility | Target | All | Properties, inspector side, cable display, colors/separators and readable selection. | [Menu][menu] |
| G7 Touch/keyboard/detachment | Partial | All | No right-click-only commands; distinguish gestures from adjustments; preserve page/window state. | [Mixer][mixer]; [GUI](GUI_DESIGN.md) |
| G8 Help/status | Target | Inspector; header | Contextual units/help, meaningful unavailable/connected states and labeled example data. | [Wrapper][wrapper]; [Toolbar][toolbar] |

## Platform boundaries

FL Studio's desktop drivers/native hosting are reference capabilities, not evidence of browser support. See [Audio settings][audio] and [Wrapper][wrapper].

| Area | GUI decision | Evidence required later |
| --- | --- | --- |
| Inputs | Reserve input/permission/disconnected states. | Exposed channels, simultaneous recording, monitoring and timing per browser/device. |
| Multiple outputs | Show destination types without invented ports. | Actual channel maps, independent outputs and cue behavior. |
| Plugins | Format-neutral capability display. | Qualified WAM/WCLAP support per plugin. Native VST/AU/CLAP requires a separate native host or source port. |
| Compensation | Defined alignment controls. | Branch, recording, automation and render alignment. |
| Scale | Navigation suitable for large sessions. | Measured track/effect budgets on supported devices. |
| Files/presets | Dæwæb state format first. | Each advertised format; no implied FL project or proprietary preset compatibility. |

GUI approval does not resolve these platform decisions.

## Source discrepancies

The [main mixer manual][mixer] specifies **500 inserts and ten effect slots**. The [effects overview][effects] retains old 99-track/eight-effect text. Use the main reference counts; do not advertise a measured 500-track dæwæb capacity.

The effects overview also retains a general wet/dry phase caution. The [FL Studio 20 notes][history] explicitly describe compensated slot mixing. Compensated recombination is the target, subject to later qualification.

Explicit detector sockets can replace FL Studio's zero-level-send convention. Visible pre-fader taps can replace send-plugin operations. These are interface adaptations preserving useful routing possibilities.

## GUI acceptance walkthrough

1. Balance channels; make a drum bus; inspect routing-aware solo.
2. Add a reverb return; compare pre/post-fader taps and detector-only kick-to-bass routing.
3. Reorder inserts, compare A/B, adjust wet/dry and expand a parallel rack.
4. Move a device without changing wiring; explicitly reroute; remove and undo under [RACK_INTERACTIONS.md](RACK_INTERACTIONS.md).
5. Choose an input, arm, choose a pickup point and inspect monitoring/alignment.
6. Automate a control, inspect mappings and switch to Waveform while retaining selection.
7. Save a channel preset and choose a stem policy with unresolved capabilities marked.

Acceptance now means coherent screens and interactions. Audio implementation and browser/device qualification remain later milestones.

## Primary references

[mixer]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/mixer.htm
[menu]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/mixer_mixermenu.htm
[properties]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/mixer_trackprops.htm
[effects]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/effects_plugins.htm
[levels]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/mixer_levelsandmixing.htm
[recording]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/recording_audio.htm
[wrapper]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/plugins/wrapper.htm
[send]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/plugins/Fruity%20Send.htm
[patcher]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/plugins/Patcher.htm
[stereo]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/plugins/Fruity%20Stereo%20Shaper.htm
[audio]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/envsettings_audio.htm
[controllers]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/automation_linking.htm
[export]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/fformats_save_export.htm
[tools]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/menu_tools.htm
[playlist]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/playlist.htm
[toolbar]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/toolbar_panels.htm
[history]: https://www.image-line.com/fl-studio-learning/fl-studio-online-manual/html/basics_new_20.htm
