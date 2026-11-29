# Movable, removable and patchable rack devices

Status: GUI interaction specification. These interactions are design targets, not implemented functionality in the current prototype.

## Devices are modules

Each instrument, effect, mixer utility and modulation device has a stable identity, visible name, front panel, rear connections, bypass state, preset/settings and saved rack position. Its identity is independent of its position, so moving a panel cannot accidentally change automation targets or saved connections.

Offer a grab handle/header, device menu and keyboard-accessible Move action. Dragging shows a translucent placement preview, compatible rack slots and a clear insertion marker. Snap to rack rows; support columns and auto-scroll near edges. Escape cancels. Multi-selection moves a group together. The same rack arrangement is used in front and rear views.

## Separate placement from signal order

Ordinary movement preserves the device's existing cables and processing order. A separate chain insertion target previews a routing change. Before dropping into a chain, show which connection will be replaced by upstream → inserted device → downstream. The user should see precisely what a move will do.

This distinction lets a user tidy the physical rack without changing the sound, while still making effect-chain reordering direct. Updating visual placement, identity, processing order and connections must be one undoable operation when they are intentionally changed together.

## Removing devices

Remove is available from the device menu and Delete while the device itself is selected; text inputs keep ordinary text-editing behavior. Preserve removed device state for Undo.

For a simple stereo effects chain, show an option to close the gap by reconnecting its previous input source to its output destination. Preview those exact routes. For multi-output, sidechain, parallel or modulation paths, list affected connections and let the user select the result; do not infer a replacement that changes unrelated routes.

Bypass is separate from Remove. Bypass leaves placement, settings and connections visible. Delete a selected cable independently of its devices. Removing an instrument must clearly identify its associated MIDI/automation references and preserve them for undo or reassignment.

## Rerouting with the rear panel

Rear sockets show signal type and direction in text and shape as well as color. Audio, sidechain, MIDI and modulation/control connections remain distinguishable. Drag from either endpoint; compatible destinations highlight and incompatible ones stay visibly unavailable. Esc cancels an unfinished patch.

Hover or keyboard-focus a socket/cable to highlight both ends and show source → destination. Multiple cables can be selected. Offer Show selected paths, dim unrelated cables and hide cables while retaining connection indicators. Provide stereo-pair handling and clear break-pair controls when supported.

A Connections list gives the same routing operations by source/destination name. This is useful for dense racks, screen readers, keyboard access and precise work without dragging. The list and cables always describe the same routing graph.

## Useful module actions

| Action | Intended result |
| --- | --- |
| Move | Change physical rack position; retain routing |
| Insert into chain | Preview and apply a specific processing-order change |
| Duplicate | Copy device settings with a new identity; explicitly choose outgoing routing |
| Bypass | Temporarily skip processing while retaining device state |
| Remove | Remove module with visible connection handling and Undo |
| Collapse | Reduce the panel to its header without changing audio |
| Group | Move or collapse a set of devices together |
| Save device preset | Save the device's sound/settings |
| Save rack preset | Save a device group and its internal routing; expose external ports |
| Front / Rear | Switch between performance controls and connections |

All actions preserve track/device names, connections and automation references through saved projects. Bridge recovery includes rack layout and routing once those project features are implemented. A missing plugin appears as a labeled placeholder that retains its saved state and references.

## Mixer relationship

Console strips, horizontal waveform lanes and rear patching are views of the same mixer. Selecting a channel highlights its associated rack devices and connections. Channel reordering preserves device identity and routing. Reordering FX slots intentionally changes processing order, with matching rear-cable updates.

Physical-looking connectors must correspond to actual supported signal paths. The design must not imply every device accepts every type of cable. Hardware-style appearance does not require imitation of a specific real device or simulation of physical electrical voltage.

## Acceptance walkthroughs for the GUI prototype

1. Move a synth to another column; its existing routing remains traceable.
2. Insert an effect between synth and bus; the drop preview identifies both replacement links.
3. Bypass, remove and undo the effect; states and connections are understandable at each step.
4. Route a kick send to a bass compressor sidechain; distinguish it from the audible main path.
5. Hide unrelated cables, find a connection by name and reroute it without dragging.
6. Switch console/horizontal/rear views; retain selection, levels and routing.
7. Reopen the design project; restore layout, collapsed state and device identities.
