# dæwæb GUI direction

Status: design direction, largely built. The user approved the realistic rack concept and requested FL Studio functionality with Reason-style physical appearance and visible routing. The rack page now implements it ([RACK_ARCHITECTURE.md](RACK_ARCHITECTURE.md) is the binding contract and supersedes this file's earlier "prototype" wording; the unit-by-unit description is in [BRIDGE_RACK_GUI.md](BRIDGE_RACK_GUI.md)), and every tool page uses the shared rack styling. Sections below that describe things which do not exist yet say so. Browser checks are automated in Chromium; physical-device and screen-reader acceptance is open (ROADMAP DW-052). "Feature parity with FL Studio or Reason" remains a documented target, not a claim.

## Approved reference direction

Use FL Studio as the functional reference for composing, arranging and mixing, and Reason as the physical/rack/routing reference. Treat feature parity as a documented target, not a claim about the current prototype. Keep all major tools independently accessible and optionally connected to Bridge.

The approved concept uses brushed metal, painted rack panels, substantial knobs, rubber buttons, inset displays, calibrated meters, clear printed labels, subtle rack screws and restrained green connection lights. Software-only devices can have original believable industrial designs; they need not imitate existing hardware. Use original dæwæb device names and branding.

Consistency matters more than ornament: one light direction, shallow useful depth, stable controls, readable contrast and scalable panels. Knobs support vertical dragging, fine adjustment and typed values. Provide keyboard focus and non-drag alternatives. Detailed textures must never reduce label contrast or hit-target size.

The rack front shows instrument/effect controls; the rear shows labeled audio, MIDI/control and sidechain connections. Automatically connect the ordinary path when a device is added. Advanced manual patching remains available, with clear directions, valid-target feedback, selected-cable highlighting and a readable connection list.

## Page family

Every major tool has its own directly accessible page and useful standalone workflow. Connecting to the Bridge is optional and explicit. A shared header makes project, connection, playback and navigation recognizable everywhere.

| Screen | Purpose | Main interface |
| --- | --- | --- |
| Bridge | Coordinate the studio | Master transport, connections, launcher, projects/recovery, live telemetry |
| Sequencer | Create musical phrases | Notes/drum steps, expression, linked variations |
| Mixer | Balance and process channels | Traditional strips or horizontal waveform lanes |
| Arranger / Song | Build a complete song | Timeline, clips, sections, transitions |
| Audio editor | Edit within a recording | Waveform, selection, edits and processing previews |
| Instruments / effects | Shape a sound | Instrument controls, effect chains and compatible plugin editors |
| Recorder | Capture performances | Inputs, levels, monitoring, takes |
| Export | Create finished files | Range, mix/stems, format and output checks |

**Built:** every row above exists as a page and as a rack unit (the Sequencer is the Piano Roll, "Instruments / effects" are the Instruments and Effects pages plus the plugin host units). **Not built:** the song-level Arranger described below (sections, MIDI clips, automation under clips, inspector, A/B alternatives) and the Sequencer's linked variations; the shipped Arranger is an eight-clip audio timeline. The sequencer creates phrases; the arranger places their instances in song time.

## Shared visual language

Charcoal surfaces, readable light text, compact controls and stable panel positions. Green glow indicates a confirmed, enabled connection, with a text label. An attention label may be amber; a disconnected or unavailable device has a dark screen and no active green glow. Selection has an outline and title so it cannot be mistaken for connection health.

**Every animated or strongly visual interface is a screen mounted inside the rack.** Piano-roll notes, arrangement clips, audio waveforms, spectra, graphical meters, MIDI activity and plugin editors belong inside an inset bezel. Put physical controls on the surrounding equipment panel. The content remains the actual interactive editor: preserve readable text, accurate pointer coordinates, native aspect ratio and supported sizing. Wide timelines can use wide rack displays. CRT styling is strongest around plugin monitors; its decoration must never distort or cover the controls. See [screen/CRT specification](PLUGIN_CRT_SPEC.md).

Bridge is a visible master controller with a session cable to each feature unit. Clicking an implemented unit opens or focuses its dedicated close-up workspace; returning should focus the existing Bridge without restarting its engine. Session cables describe shared control/timing. Audio, MIDI and sidechain patches belong in the relevant device routing view. See [Bridge rack behavior](BRIDGE_RACK_GUI.md).

Show tool name, project name and Standalone / Connected state on every page. Desktop supports separate pages/windows; narrow screens focus on one workspace. Never invent live CPU numbers, MIDI traffic or waveforms. Mockup data must be identified as examples. Unbuilt tools have a Planned label.

## Mixer

**Functional target:** the substantial capabilities of FL Studio's Mixer, audited against its official manual: channel processing, integrated EQ, inserts/effect state and wet levels, sends/buses/sidechains, automation/control linking, recording points, input/output assignment, latency compensation, channel/layout management and metering. See MIXER_CAPABILITIES.md for the detailed design inventory when available.

**Traditional, default:** compact physically rendered faders, calibrated peak meters, pan, mute/solo/arm and a selected-channel effects rack. Keep the Master distinct and channels consistent. Give FL-style operations Reason-like materials, depth and visual routing.

**Horizontal:** each channel is a row with name, audio waveform, playhead and the same level/pan/mute/solo controls. Align rows to a shared time ruler. Indicate pre-fader versus processed waveforms. Switching layouts preserves playback, selection and settings.

**Rear / Routing:** patch sockets and cables reveal inserts, channel outputs, buses, sends and sidechain paths. Show socket direction and signal type in text as well as color. Hover/focus highlights both ends; unrelated cables can be dimmed. The console, horizontal lanes and routing panel are three views of the same mixer state. Routing may open as a drawer for side-by-side inspection or fill the workspace.

Native plugin hosting and hardware-specific I/O need a separately qualified backend or companion. Designing these controls does not mean a browser can host an arbitrary desktop plugin binary.

The standalone Mixer has synthesized Keys and Drums tracks with actual rendered waveforms, and an imported-audio mode (`/mixer/?media=1`, up to eight PCM16 tracks). The rack's Mixer unit adds a patchable stereo mix with two aux send/return pairs that exist as cabling only (no per-channel send levels, no pre/post, no group buses) and the effect units as inserts on the master chain by cabling. Buses, per-channel sends and automation are DW-051, In progress.

## Sequencer: Phrase Canvas

Use familiar left-to-right time and a note/drum grid. Default actions: add, move, resize, repeat, make variation, lock notes and undo. Reveal velocity, swing, probability and automation only when requested.

The signature idea is **linked variations with locked musical anchors**. Repeat a two-bar bass phrase four times, lock its opening note and rhythmic accents, and add a fill to the fourth repeat. Later shared edits can propagate while retaining the fill. Changed notes carry difference markers. Always identify whether an edit affects This variation or All linked repeats. Show conflicts instead of silently overwriting.

Variation tools preview concrete resulting notes before Apply. Save random seeds and make rendered results predictable. Performance mode can queue a phrase for the next beat/bar with a visible countdown controlled by the Bridge. These are design proposals, not implemented features (the shipped Piano Roll has an eight-beat grid with note length and velocity, undo and no linked variations).

## Arranger / Song view

**Top:** compact shared transport, then a bar ruler, loop handles and named sections such as Intro, Verse and Chorus. Section names are editable, not imposed genre rules.

**Left:** track name/type/color, mute, solo and record arm when relevant. Keep processing controls on the Mixer page. Add track offers supported audio, instrument and group types.

**Centre:** audio clips show waveforms; MIDI clips show miniature notes. Automation expands beneath its target. Strong bar lines and quieter subdivisions keep time readable. Drag to move, drag edges to trim, modifier-drag to copy, and multi-select to move groups. Distinguish trim handles from repeat handles. Snap choices stay visible.

Double-click MIDI to open the Sequencer page at that phrase; double-click audio to open its source/range in the Audio Editor. Preserve arrangement context and provide a clear return to the selected clip.

**Right:** contextual inspector for the selected clip: name, start, length, source, transpose, gain, fades, repeat/link status. Multiple selections show shared settings and a count. No selection shows song details and a useful action hint.

**Bottom, optional:** full-song overview with a draggable viewport for orientation while zoomed into a transition. Hide it on narrow screens before shrinking the editing area.

A distinctive later candidate is section A/B alternatives: audition a shorter intro or a chorus without drums while keeping shared material linked. Only one alternative plays; active and queued alternatives must be unmistakable. Validate with an interaction prototype before inclusion.

## Design order

1. Agree shared header, connection states and navigation.
2. Refine the Mixer layouts and Sequencer phrase interactions.
3. Design Arranger desktop, narrow layout and empty state.
4. Design Audio Editor and instrument/effect controls.
5. Design Recorder and Export.
6. Walk through making a song, connecting tools, reopening projects and recovering a closed page using GUI prototypes.

Acceptance for the design is visual and interaction clarity, checked in the real pages. Audio, crash recovery and plugin behaviour are covered by the automated suites listed in [VALIDATION.md](VALIDATION.md); physical devices are not.
