# Architecture

The browser app uses native ES modules and one static entry point per workspace. Bridge coordinates connected Piano Roll and Mixer tabs. The [implementation reference](wiki/Features-and-Architecture.md) maps current file formats, engine responsibilities and limits. The sections below also describe design requirements for future integration. See the [GUI direction](GUI_DESIGN.md) and [Bridge design contract](BRIDGE_IMPLEMENTATION.md).

## Execution modes

### Standalone

Each tool owns its local working state and an audio engine when needed. It accepts usable inputs and can save/export independently. No Studio page or account is required for the core local workflow. Closing unrelated pages must not affect it.

### Connected Studio

Tools explicitly attach to one session. Exactly one owner controls authoritative project state, undo/redo, transport, audio processing, and saving. Attached tools send commands and receive state updates. They do not start independent playback engines for the connected session.

### Mode transitions

Make Standalone versus Connected to Studio visible. Preserve unsaved local work before attaching. Clearly identify the destination session and obtain a current state snapshot before enabling connected edits.

Stop or suspend standalone playback before connected playback can begin. Commands carry a session ID, command ID, and revision information so stale or duplicate edits can be detected.

Transfer serializable project data, media, presets, and commands; do not assume live audio nodes can move between engines. Detaching must preserve work and report any unavailable media. If the engine owner closes/reloads, connected pages show a disconnected state and preserve recoverable changes. Automatic ownership transfer is a later feature.

## Shared responsibilities and extension targets

| Module | Responsibility |
| --- | --- |
| Project model | Versioned compositions for synth and drum tracks, plus separate bounded media formats. Shared routing and automation remain design targets. |
| Commands | Validated changes, revisions, undo, and redo |
| Engine | Audio clock, scheduling, transport, processing graph, and rendering |
| Media | Decode, asset identities, waveform data, and missing-media detection |
| Storage | Autosave, portable import/export, and recovery |
| Planned plugin adapters | Audio/events, parameters, state, delay, lifecycle, and editor handling |
| Session link | Attachment, state snapshots, commands, disconnection, and ownership |
| UI components | Common controls, accessible interactions, and touch behavior |

Tools reuse these modules. Independent pages must not require separate implementations of the same foundations.

## Audio and musical timing

The engine's audio clock controls notes, playback, and automation. UI animation and browser-window messages do not define musical timing.

Preserve source media; store clip positions, offsets, fades, and processing separately. Define tempo-change behavior before adding tempo maps.

Preview and export must interpret the project and processing graph consistently. Specify effect tails, selection boundaries, sample-rate conversion, and unsupported offline processors. Distinguish recording alignment from processing-delay compensation.

## Page lifecycle

Each implemented tool has a directory containing its own entry document. The Pages package preserves those directories and tests navigation under the project path.

Keep a tool's engine outside its visible control components. Visual navigation must preserve or explicitly save the working session. Opening a plugin editor must not create a second processing instance; closing it must not stop that instance.

Docked panels and detachable windows are later presentation options. Mobile should favor one visible page at a time and handle audio interruption/resume explicitly.

## Persistence and portability

Browser autosave and explicit portable project export are separate requirements. Portable projects contain required media or clearly identify missing assets. Interrupted saves and storage exhaustion must preserve a recoverable previous version.

Store plugin identity, version, and settings. Missing-plugin handling preserves settings and reports the unresolved dependency. Frozen/rendered audio is a planned portability option.

## Plugin direction

WAM 2 is the initial browser target. Evaluate WebCLAP using concrete web builds. Native desktop binaries require a separate native host or source port. See [plugin strategy](PLUGIN_STRATEGY.md).

## Qualification

Verify every tool from a fresh direct page load without other tools or Studio running. Separately qualify connected edits, one-engine ownership, undo, attach/detach, interruption, close/reopen, and export.

Record browser/device versions, project configuration, sample rate, processor load, and measured results before claiming compatibility or performance.
