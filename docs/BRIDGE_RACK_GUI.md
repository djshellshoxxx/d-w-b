# Bridge rack and screen behavior

Status: describes the shipped rack page. The product shape and contracts are in [RACK_ARCHITECTURE.md](RACK_ARCHITECTURE.md) (which supersedes the earlier "prototype" wording of this file and of [GUI_DESIGN.md](GUI_DESIGN.md)); the page layer is documented in [src/rack/app/README.md](../src/rack/app/README.md). Browser checks are automated in Chromium (see [VALIDATION.md](VALIDATION.md)). Physical touch devices and screen readers are not qualified (ROADMAP DW-052).

## Studio overview

`/bridge/` (also `/` and `/studio/`) is the rack: full-viewport cabinets of units with a front (controls and live readouts) and a rear (jacks and cables). **Bridge** is the BR-01 unit inside it, the session coordinator: transport, tempo, level, project controls and ownership. It has eleven session link jacks and a clock jack; the default rack cables each link jack to the matching unit's link jack and the clock to the Drums and Sequencer. Link cables carry session control and timing. Audio and MIDI cables are real routing: the audio runtime builds its graph from the cables, so cutting the `sequencer.midi-out -> synth.midi-in` cable silences the synth.

![The rack front](assets/bridge-rack.webp)

![The rack rear with its default patch cables](assets/bridge-rear.webp)

![The rack at a phone width](assets/phone-rack.webp)

The default rack has 16 units. Placement in a cabinet is separate from signal order, and moving a unit never changes a cable.

| Unit | Model | Opens | Notes |
| --- | --- | --- | --- |
| Lightning (power) | PWR-8 | nothing | The mains: switching it off ramps the rack's output to silence. |
| Bridge | BR-01 | the Studio dialog | Transport, tempo, level, checkpoints, ownership, session links. |
| Piano Roll (sequencer) | PC-4 | Piano Roll | Sends MIDI to the Synth and Drums; shows project notes and session MIDI rate. |
| Instruments (synth) | SY-2 | Instruments | The built-in synth, with an Audition key. |
| Drums | DR-2 | Instruments | The built-in drum voices. |
| Mixer | MX-5 | Mixer | Project tracks, master, two aux send/return pairs (cabling only), headphone. |
| Contour EQ, Press compressor, Drift delay | EQ-3, CP-1, DL-2 | Effects | The master chain by default. Press has a real sidechain jack. |
| Recorder | RC-3 | Recorder | Rec / Stop keys record from the unit's own input (see the app README). |
| Audio Editor | WE-4 | Audio Editor | A passive unit: its output jack is silent in the rack until a page feeds it, and the editor plays through its own page. It is not part of the rack export. |
| Arranger | AR-4 | Arranger | Plays the attached media mix into the mixer. |
| Export | EX-2 | Export | RENDER / CANCEL write the rack mix as a WAV (see the app README). |
| HX-C (WebCLAP host), HX-W (WAM 2 host) | HX-C, HX-W | the plugin's own editor | Load a bundled plugin, cable it like any unit. |
| Monitor | MN-2 | nothing | Speaker and headphone output, with level, dim and mute. |
| Patchbay | PB-48 | nothing | Not in the default rack; added from the dock's **+ Unit** menu with Contour, Press, Drift and further plugin hosts. |

A unit that has a tool page opens it as a close-up (the page in an overlay iframe, `?embed=1`) or, from the pop-out button or a Shift-click, in its own named window. Units without a tool page (power, Monitor, Patchbay, plugin hosts) have nothing to open.

## Connection and activity

A page must complete the session handshake before its link jack and lamps light. Opening a URL alone never lights anything. Connection state follows the real owner and peers: losing the heartbeat, disconnecting the peer or losing ownership removes the active glow. The online counter counts distinct tool types; the peer list separately identifies multiple page instances.

Connected means the tool is available to the shared project; playback need not be running. A stopped tool stays lit and reads Ready. A suspended audio context reads Suspended and has no fabricated meter motion. Tool-level power, effect bypass, connection health and transport playback are different states; none is inferred from whether samples are currently silent.

A standalone tool in its own tab stays dark on the Bridge until it connects, even while its local editor is in use; it can still operate locally.

Readouts are real or absent. MIDI/s on the Piano Roll unit is session-wide engine event activity, including drum events, not external MIDI-device telemetry. Meters are analyser peaks of the rack's own AudioContext, shown only after the first gesture and only while the context runs; they are not true-peak or CPU measurements. A missing reading is an em dash, and an unavailable feature stays dark.

## Navigation and cables

Cables are physical: they sag, are coloured by signal type, can be dragged from either end, glow on valid targets, and are selected and deleted by click or keyboard. The Connections list shows the same graph for keyboard and screen-reader use. Moving a rack unit is a layout operation; rerouting is a separate deliberate edit, and both are undoable. Effect-chain order, mixer buses and sidechain or event connections are edited on the rear panel or in the Connections list.

A pop-out opens the standalone tool in the named window for that session; focusing an already open window must not navigate or reload that document. Popup or focus restrictions produce a message so the user can switch to the existing tab. A read-only duplicate Bridge page does not claim the owner's window name.

## Universal screen rule

All changing or strongly visual content sits in a mounted screen: the readouts, piano grid, timeline, waveforms, spectra, graphical meters and plugin editors. The screen area stays flat, readable and interactive. Frames, screws, shadows and reflections remain outside hit targets or ignore pointer events. A large workspace can expand while keeping its identity and state. Plugin hosts mount a plugin's own editor (a sandboxed webview for a WebCLAP editor, the plugin's element for a WAM) or, when it has none, the automatic parameter panel. See [plugin strategy](PLUGIN_STRATEGY.md) and the [CRT specification](PLUGIN_CRT_SPEC.md).

The standalone Effects page keeps its own layout (local persistence, adding and removing modules, Undo, bypass and collapse, drag placement with up/down alternatives, serial route ordering independent of physical placement). It processes audio through the built-in EQ, compressor and delay only and shows empty WebCLAP / WAM 2 housings; plugins are hosted in the rack, not on that page.

## Qualification still required

Automated Chromium runs cover seven viewport sizes from 320x568, front and rear, keyboard patching and moving, emulated touch, reduced motion and axe-core scans. Still required: physical touch hardware, a screen reader, safe-area insets and orientation changes on a real phone, tab reuse behaviour across target browsers, and stopped, suspended and disconnected states on real devices. Unit and automated checks do not replace these.
