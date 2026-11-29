# Bridge rack and screen behavior

Status: implemented GUI prototype and design specification; browser visual and cross-page qualification pending. GUI remains the current priority. No new audio engine or plugin adapter is supplied by this change.

## Studio overview

Bridge is a physical-looking BR-01 master controller above a wood-edged rack. The master face holds project controls, transport, tempo, level and session ownership. The eight-port patchbay has one visible cable to each feature's distinct equipment unit. Insets show real available telemetry, while metal panels carry readable labels and controls.

| Rack unit | Current page/status | Display |
| --- | --- | --- |
| Piano Roll / Sequencer | Existing note/audio prototype | Actual project-note thumbnail and playhead, BPM, note count, session MIDI events per second |
| Mixer | Existing two-built-in-track prototype | Actual Keys, Drums and master monitoring meters, peak, track count and master level |
| Effects | Standalone layout preview | Dark Bridge slot; individual effect panels and WebCLAP/WAM 2 CRT housings on its page |
| Instruments | Planned | Dark, labeled Planned |
| Arranger | Planned | Dark, labeled Planned |
| Audio Editor | Planned | Dark, labeled Planned |
| Recorder | Planned | Dark, labeled Planned |
| Export | Planned dedicated page | Dark, labeled Planned; the existing Bridge's limited WAV export remains available |

Concept images can show future devices and example plugin editors, with an explicit example-data label. The code must show its actual capability and connection state.

## Connection and activity

A page must complete the session handshake before its Bridge unit, sockets and cable illuminate green. Opening a URL alone never lights it. Connection state follows the real owner and peers. Losing the heartbeat, disconnecting the peer, or losing Bridge ownership removes the active glow. The online counter counts distinct tool types; the peer list separately identifies multiple page instances.

Connected means the tool is available to the shared project; playback need not be running. A stopped tool remains lit and reads Ready. Suspended audio reads Suspended and has no fabricated meter motion. The current prototype has no independent per-tool engine power switch; Disconnect ends its active Bridge link. Future power controls must report their state separately and extinguish the powered device when off.

The Bridge representation of a standalone tool stays dark even when its local editor is in use. A standalone tool can still operate locally. Tool-level power, effect bypass, connection health and transport playback are different states; none should be inferred merely from whether samples are currently silent.

MIDI/s on the Piano Roll unit is explicitly **session-wide** engine event activity, including drum events. It is not external MIDI-device telemetry. Levels are existing mono monitoring peaks, not true-peak or CPU measurements. Missing readings use an em dash, and unavailable features stay dark.

## Navigation and cables

Ordinary clicks open or focus a named same-origin workspace for the requested session. Focusing an already open workspace must not navigate or reload that document. Modifier-clicks retain browser behavior. Popup/focus restrictions produce a message so the user can switch to the existing tab. Read-only duplicate Bridge pages do not claim the owner's window name. Browser qualification must verify this behavior, including separately opened tabs.

These visible overview cables carry session control/timing, not audio buffers. Effect-chain order, mixer buses and sidechain/event connections use the tool's own rear panel or Connections view. Moving a rack unit is a layout operation; rerouting is a separate deliberate edit.

## Universal screen rule

All changing or strongly visual content sits in a mounted screen: Bridge readouts, piano grid, timeline, waveforms, spectra, graphical meters and plugin editors. The screen area stays flat, readable and interactive. Frames, screws, shadows and reflections remain outside hit targets or ignore pointer events. A large workspace can expand while keeping its identity and state.

The Effects preview provides local layout persistence, adding/removing modules, Undo, bypass/collapse, display expansion, drag placement with up/down alternatives, and serial route ordering independent of physical placement. It has no processor, plugin loading or Bridge connection yet. WebCLAP and WAM 2 are requested compatibility targets behind separate future adapters. See [plugin strategy](PLUGIN_STRATEGY.md) and [CRT specification](PLUGIN_CRT_SPEC.md).

## Qualification still required

Check live cables and screen contrast at desktop, tablet and 320px widths; keyboard focus; drag and non-drag interactions; expand/collapse; local saving failures; stopped/suspended/disconnected states; multiple peer instances; tab reuse without engine restart; and reduced motion. Unit and static checks do not replace these browser checks.
