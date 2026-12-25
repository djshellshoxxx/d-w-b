# Rack architecture (v2 GUI) — contracts for all workstreams

Status: build contract. Supersedes the "prototype" wording in GUI_DESIGN.md / BRIDGE_RACK_GUI.md where they conflict. Specs still binding: RACK_INTERACTIONS.md, PLUGIN_CRT_SPEC.md, PLUGIN_STRATEGY.md. Hardware models: HARDWARE_REFERENCE.md. Plugin host facts: PLUGIN_HOST_RESEARCH.md.

## 1. Product shape

* `/bridge/` (also `/`, `/studio/`) = **the Rack**: full-viewport (`100dvh`) studio of rack cabinets. No page chrome besides the rack itself (no wasted space: rails touch the viewport edges, panels fill the cabinet width, no decorative margins). Wide screens: 2–3 cabinets side by side (road-case look) so every unit is visible; phones: one cabinet, vertical scroll, units reflow to "compact faceplates" (touch targets >= 44 CSS px).
* Every unit has **FRONT** (performance controls + live telemetry/“screens” + essential ports: headphone/monitor jack, mic/line input, MIDI in, power) and **REAR** (all other jacks, IEC power, patch cables). `Tab`-less flip: button on each unit ears + global FRONT/REAR toggle + key `R`. Rear view = how you rewire. Cables are real routing, not decoration.
* Tools keep their own routes (`/piano-roll/`, `/mixer/`, ...). Opening a unit's screen opens a **close-up**: the same tool page in an in-page overlay iframe with `?embed=1` (chrome-less, rack-skinned), plus a "pop out" button (new tab, old behaviour). Tool pages are standalone-capable and use the shared rack theme.
* Everything else in this doc is portable ES modules, zero dependencies, no bundler, no build step. HD = vector (SVG/CSS), crisp at any DPR.

## 2. Layout and ownership (exclusive file ownership; do not edit another workstream's files — request via report)

```
src/rack/core/      WS-A  pure logic, no DOM, node-testable
  geometry.js         EIA-310 constants, u<->px, layout fill/packing, breakpoints
  patch-graph.js      ports, cables, validation, auto-connect, topo order, serialization
  rack-state.js       state schema v1, validate/migrate/limits, commands + undo/redo
  device-kinds.js     descriptors (ports, params, height U, front/rear port sets); no DOM
src/rack/ui/        WS-B  DOM+SVG, no app logic
  kit.js              knob fader button led lcd segment ladder-meter jack screw ear handle vents toggle
  rack.css            tokens + chassis + panels + themes (reduced-motion, high-contrast, plain screen)
  chassis.js          cabinets, fill-viewport layout, flip, drag-move, compact reflow, a11y
  cables.js           SVG cable layer (sag physics), drag-to-patch from either end, highlight
  connections.js      keyboard/screen-reader Connections list (same graph as cables)
  closeup.js          iframe overlay manager (embed, pop-out, focus return)
src/rack/devices/   WS-C  one file per device: faceplate front()/rear() using kit
src/rack/audio/     WS-D  runtime.js (patch graph -> WebAudio) + adapters/*.js
src/rack/app.js     WS-G  Bridge page assembly (+ bridge/index.html, src/bridge.js adaption)
src/plugins/        WS-E  wclap/, wam/, plugin-device.js, registry.json, assets/, sources/
src/*.css|js tools  WS-F  tool close-up restyle + ?embed=1 (each tool page file)
tests/ scripts/     WS-H  qa
```

## 3. Core contracts (WS-A)

**Port**: `{ id, label, dir:'in'|'out', type:'audio'|'midi'|'link'|'cv', channels:1|2, side:'front'|'rear', multi?:bool, sidechain?:bool }`. Text label always shown; shape+colour per type: audio = round 6.35mm jack (L/R pair = two jacks, "pair" flag), midi = 5-pin DIN, link = RJ/3.5mm session, cv = 3.5mm (gate/CV, Reason style).

**Device descriptor** (`device-kinds.js`): `{ kind, name, vendor:'dæwæb', model, units:1..6, ports:[Port], params:{id:{label,min,max,step,initial,unit,curve?}}, tool?:'piano-roll'|..., hardwareRef:string }`.

**Cable**: `{ id, from:{device,port}, to:{device,port} }`. Rules: out->in only; same `type`; stereo<->stereo or mono->stereo (dual-mono) with explicit flag; an `in` port accepts one cable unless `multi`; `out` fans out; no audio feedback loops (cycle detection, except through a delay-flagged device); max 256 cables, 64 devices; ids `[A-Za-z0-9_-]{1,64}`.

**Rack state v1** (persisted JSON, <= 256 KiB): `{ version:1, cabinets:[{id, slots:[deviceId|null...]}], devices:[{id, kind, name, bypassed, collapsed, side?:'front'|'rear', params:{}, plugin?:{adapter,pluginId,version,assetSha256,state?:base64}}], cables:[Cable], view:'front'|'rear', selection?:[] }`. Placement (cabinet/slot) is independent of signal order (RACK_INTERACTIONS "Separate placement from signal order"). `validateRack(input)` throws on any violation, caps strings, rejects `__proto__`/prototype keys, never mutates input.

**Commands** (each pure `(state, args)->{state, undo}`; all unit-tested; one undoable transaction when several edits are intentional together): `addDevice, removeDevice(closeGap?), moveDevice, insertIntoChain(preview first), connect, disconnect, bypass, collapse, duplicate(withRouting), rename, setParam, group/ungroup`. `previewRemove(state,id)` and `previewInsert(state,id,between)` return the exact routes replaced. `autoConnect(state, deviceId)` = Reason-style default routing on add (instrument -> first free mixer channel; effect -> inserted before master send; plugin host per ports).

**Default studio template**: Power(Lightning) · BR-01 Bridge · Piano Roll · Synth(Instruments) · Drums · Mixer · Effects(Contour/Press/Drift) · Recorder · Audio Editor · Arranger · Export · Plugin hosts (WebCLAP, WAM 2) · Monitor Interface (speakers + front headphone jack). Cabinets by role. Template is data, validated by `validateRack`.

## 4. Audio runtime (WS-D) — owner page only

The Rack page that owns the session (Web Locks) also owns the single `AudioContext`. `runtime.js`: `new RackRuntime({context, engine, state})`, `.apply(state)` diffs and (re)builds only changed nodes (no clicks: ramp gains 8 ms), `.dispose()`. Adapter interface: `create(context, device, services) -> { inputs:{portId:AudioNode}, outputs:{portId:AudioNode}, params:{id:(value)=>void}, meter?:AnalyserNode, dispose() }`. Adapters: `synth`, `drums`, `click`, `mixer` (project tracks gain/pan/mute/solo; N channel inputs), `effect-eq|compressor|delay` (live nodes sharing parameter mapping with `effects-render.js` offline path: one source of truth), `media-playback`, `input` (mic, via getUserMedia on user gesture), `monitor` (destination + headphone tap), `plugin` (WS-E instance). MIDI cables carry timestamped events (`{t, status, d1, d2}` on the audio clock via engine scheduler) from `sequencer` outputs to instrument inputs. Existing `AudioEngine` gains an **opt-in routing seam** (default behaviour and every existing test unchanged): channel/master outputs are patchable nodes. Meters = real AnalyserNode data only. Muted/bypassed/unpatched = silence/pass-through as specified, never fabricated activity.

Integration facts (verified in `scripts/rack-audio-qa.py` S8/S9 and `scripts/rack-app-qa.py` `plugins`/`routing`): every audio jack in the rack is stereo, patchbay points included (`in-NN`/`out-NN`, ids unchanged; a stored rack that fed a legacy mono patchbay jack still loads, see `normalizeCables`), so device -> patchbay -> device carries the stereo image. The Press compressor's `sidechain` jack really keys the gain reduction: a cable on it routes the input through `audio/keyed-compressor.js` (an AudioWorklet from a Blob URL, the same block function in a ScriptProcessor fallback for contexts without worklets), unpatched it is the native `DynamicsCompressorNode`; `telemetry.gainReduction` is the node's real `reduction` (or the keyed processor's), `telemetry.sidechain` is `open|pending|keyed|unavailable` and the front prints `SC KEYED`/`SC N/A` accordingly. The app stores plug-in state with `app/persist.js` (see `src/rack/app/README.md`). The Recorder unit records for real (`app/recorder-host.js` over the portable `src/recorder-core.js`, which the standalone Recorder page uses too): Rec arms, a second Rec records from the unit's input (microphone or a cabled `in`), Stop commits the take to the recorder recovery record and, when the session allows, adds it to the attached media mix as one project edit; it is plain capture with no latency alignment, so it is not the aligned overdub of DW-050 (verified in `scripts/rack-recorder-qa.py`, `tests/recorder-*.test.js`).

## 5. Plugin hosts (WS-E)

`src/plugins/host-contract.md` + code: `loadPlugin(descriptor, {context, midi}) -> PluginInstance { node:AudioNode|null, inputs, outputs, params:[{id,name,min,max,default,unit}], setParam(id,v,t?), getParam(id), saveState()->Uint8Array, loadState(bytes), createGui(container,{width,height})->Promise<handle|null>, destroyGui(), noteOn/Off/send(midi,t), latencySamples, dispose() }`. Adapters: `wclap/` (WebAssembly CLAP module in AudioWorklet; process() per block, event+param bridge, state ext, webview ext get_uri/get_resource/messages when present, else auto parameter panel) and `wam/` (WAM 2 SDK: initializeWamHost, createInstance, createGui/destroyGui, getState/setState). Missing/failed plugin = labeled placeholder keeping saved state. Editor close != bypass != disconnect != removal (PLUGIN_CRT_SPEC). Bundled test plugins ship with licenses + `SOURCE.md` + sha256 and are verified at load. Cross-origin isolation (SharedArrayBuffer) only if the verified ABI needs it; plan in PLUGIN_HOST_RESEARCH.md.

## 6. UI rules (WS-B/C/F)

* Layout: root `display:grid; height:100dvh; width:100vw`. Cabinet count = f(viewport width) (>=1500: 3, >=900: 2, else 1). Units stretch to cabinet width, height = U * unit-height, where unit-height scales (clamped 52..96 css px/U) so cabinets exactly fill the viewport height when content fits; otherwise cabinets scroll vertically with sticky rails. No margins/gaps outside rails. `prefers-reduced-motion`: no flip/cable animation. High-contrast + plain-screen (no CRT effects) modes.
* Panels: brushed-metal/painted gradients, rack ears with oval slots and screws, silkscreen legends (text >= 9 px equivalent at 1x and readable), one light direction (top-left), depth shallow. Knobs: SVG/CSS skirted, pointer cap; drag vertical, Shift fine, wheel, arrow keys, double-click typed entry, `role=slider` with aria values. Faders, rubber buttons with LEDs, LED ladders, segment/LCD/VFD/CRT screens. Every strongly-visual surface (piano grid, waveforms, spectra, meters, timelines, plugin editors) lives inside an inset screen; scanlines/glow are pointer-transparent and optional.
* Front essential ports (hardware-correct): headphone out + level (Monitor), mic/line in (Recorder/Input), MIDI in (Sequencer), power switch + lamp (every unit), session link LED. Everything else = rear.
* Rear: jacks with printed labels, direction + type in text, IEC inlet; cables are physical (sag, colour per type), drag from either end, valid targets glow, invalid dim, Esc cancels, click cable to select/delete, hover highlights both ends, "show selected / dim others / hide cables". Connections list = same graph (keyboard+SR). Moving a unit never changes cables.
* Mobile: compact faceplates (controls wrap into rows), pinch/scroll, long-press = drag handle, bottom-sheet menus, no hover-only features, safe-area insets, `touch-action` set so knob drags do not scroll, 44px targets.
* States per PLUGIN_CRT_SPEC table (connected/active glows; disconnected/off dark; suspended/stale labels). Selection = outline, never glow.

## 7. Quality bar

* Node tests for every core/runtime module (`node --test tests/*.test.js`), incl. seeded fuzz of validators/commands (deterministic seeds; no new deps). Browser journeys in Python Playwright (repo convention) for Chromium/Firefox/WebKit where available. Every new file: header (purpose, licence), JSDoc for exported API. Third-party code: separate dir, `THIRD-PARTY-NOTICES.md`, licence+URL+commit recorded.
* Never claim device/browser acceptance not actually run. Failures are reported with output, not hidden.
