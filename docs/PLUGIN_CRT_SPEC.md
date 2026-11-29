# Rack screens and plugin CRT housing

Status: GUI specification and future acceptance criteria. The Effects page includes CRT layout housings with no plugin loaded. Custom plugin hosting, live plugin editors and adapter compatibility remain unimplemented. WAM 2 and WebCLAP are both requested targets; use [plugin strategy](PLUGIN_STRATEGY.md) for their separate hosting responsibilities.

## Universal display rule

**Every animated or strongly visual workspace lives inside a screen mounted in the studio rack.** This includes plugin editors, piano rolls, arranger timelines, waveforms, spectrum views, modulation displays and graphical metering. Physical knobs, switches, faders, sockets and labels remain on the surrounding chassis where appropriate.

The screen contains the actual live editor or visualization. Its bezel, mounting ears, screws and housing provide the studio appearance around that content. A screenshot, decorative monitor or noninteractive reproduction does not satisfy this requirement. Preserve the original interface and put the physical shell around it.

Apply this consistently in the Bridge overview and close-up tool pages. Large workspaces can use wider rack displays; the CRT reference does not force every editor into a 4:3 rectangle. See [GUI direction](GUI_DESIGN.md) and [device movement and routing](RACK_INTERACTIONS.md).

## Shared shell

| Region | Required behavior |
| --- | --- |
| Chassis and rack handle | Stable device identity; move, select and open close-up using the rack interaction rules. Dragging this handle never operates a plugin control. |
| Nameplate | Tool/plugin name, user instance name and WAM 2 or WebCLAP badge where relevant. Format is factual metadata. |
| Screen viewport | Actual editor or visualization, with its own interaction surface and readable content. |
| Preset area | Current preset/state name; save, recall and modified-state feedback when supported. No claim of cross-format preset conversion. |
| Status area | Separate text and indicators for connection, engine availability and bypass/power. No invented activity or telemetry. |
| Editor controls | Open, collapse, close editor, expand and return to rack. Tooltips state their effects. Closing the editor does not mean removing the device. |
| Routing entry | Open rear connections or the equivalent Connections list. Ports describe the real graph, including sidechain/event paths where supported. |

Every effect has its **own** rack slot, identity, state, bypass, connections and screen/editor access. A compact slot may collapse its editor while retaining a nameplate and controls. The Effects page can hold several visible screens, with a close-up for the selected device. The user can move, remove and reroute each effect independently; physical reordering does not silently rewrite the signal chain.

## Preserve the editor's geometry and controls

1. Begin with the editor's supported dimensions and aspect ratio. Grow the rack frame around it, or use a neutral margin where necessary. Keep the content plane flat.
2. Resize through the adapter's supported interface. Respect fixed sizes, minimum/maximum sizes and aspect constraints. Avoid stretching or clipping controls to fill a decorative screen.
3. Offer an expanded/fullscreen view of the same instance. On narrow screens use a focused viewport, scrolling or supported responsive layout; do not make small text the only way to reach controls.
4. Keep pointer coordinates, dragging, wheel handling, touch gestures and focus aligned with the actual editor. Decorative reflections/scanlines must not receive pointer input. Rack drag handles stay outside the editor.
5. Preserve keyboard access and visible focus. Define a reliable route back to host controls without capturing shortcuts during text entry or plugin gestures. Expose named host parameters where available; record limitations of custom canvas editors instead of claiming that a bezel supplies accessibility.
6. Make CRT decoration optional and restrained. Glow may live on the surround; moving scanlines, flicker, geometric warping and blur must not impair text or hit targets. Respect reduced-motion and high-contrast preferences. A plain, crisp screen mode is required.

CSS scaling is a compatibility decision to test, not a substitute for a plugin's resize contract. Screenshots used for design review must be labeled as examples; the eventual editor must remain live.

## Adapter-specific editor lifecycle

### WAM 2

Await createGui, mount its returned Element inside the screen viewport, and retain the same processor instance. When closing that editor, remove the Element and call destroyGui with it. WamNode.destroy is processor teardown and must not run merely because the editor closed. Reopen the GUI against the retained instance. [WAM API lifecycle](https://github.com/webaudiomodules/api)

This shell does not assume that arbitrary WAM elements can be moved into an iframe or another browser page. The adapter must qualify their dependencies and any remote-control bridge. Until then, keep the custom editor in its owning document and provide the connected tool with supported host controls or an explicit editor-opening action.

### WebCLAP

Use a compatible browser build with the negotiated draft webview extension. The current header identifies clap.webview/3: get_uri supplies the initial page, get_resource supplies embedded assets, and the host bridges binary messages between the webview and plugin. The webview window API uses logical sizing; its header explicitly excludes set_scale. Record the exact supported extension revision. [CLAP draft webview interface](https://github.com/free-audio/clap/blob/main/include/clap/ext/draft/webview.h)

Where provided, clap.gui supplies create/show/hide/destroy, sizing and resize negotiation. Respect can_resize, adjust_size and resize requests rather than stretching the page. GUI destruction releases editor resources; instance removal is a separate host operation. [CLAP GUI contract](https://github.com/free-audio/clap/blob/main/include/clap/ext/gui.h)

The adapter must resolve the plugin's page/resources and bridge messages to the correct instance. An arbitrary iframe showing the plugin's website is not a plugin host. A missing or incompatible custom webview can fall back to available host parameter controls, with the limitation stated. Cross-page editors require an explicit, qualified message and lifecycle bridge; the common shell alone does not provide it.

## Bridge connection and illumination

The Bridge shows one visible session cable to each connected tool. That cable represents the tool's studio connection; individual audio, sidechain and event routes remain available on device rear panels and in the Connections list. Do not draw one tool cable as though it were necessarily one mono/stereo audio channel.

Apply the user's latest rule: **connected and active glows; disconnected or off is dark.** Connection and power are separate facts. For this design, active means the tool is enabled and available to the shared project. Playback can be stopped while its editor is ready. Audio availability has its own status, and sound meters can remain at zero during silence without making a healthy connection appear lost. The current prototype's Disconnect action removes the session link; independent per-tool power controls remain a future extension.

| State | Bridge port/cable | Tool screen |
| --- | --- | --- |
| Connected, enabled, engine ready | Confirmed active glow and Connected label | Live content; activity only from actual data |
| Connected, tool off | Dark; Connected / Off text | Dark display with an accessible power control outside it |
| Connecting | No active glow; explicit pending label | Progress, never fabricated motion |
| Connected, enabled, audio suspended | Connection stays acknowledged; explicit Suspended label | Editor remains available; resume audio action and no fabricated meter motion |
| Disconnected | Dark; Disconnected label | Local/standalone state is identified separately |
| Standalone and locally active | Bridge connection remains dark | Fully usable local editor; Standalone and local power status visible |
| Missing/failed plugin | No false active glow on that device | Labeled recovery view retaining its identity, routes and saved state |

Bypass is neither editor closure nor disconnection. A bypassed effect can keep its editor readable and its studio connection healthy; its processing status must say Bypassed. Device indicators and Bridge tool indicators refer to their labeled scope, so one failed effect does not falsely disconnect the entire Effects tool.

This state mapping refines earlier descriptions that treated any confirmed connection as enough to glow. Selection uses an outline/nameplate, never the active-connection glow.

## Shared state and navigation

Moving a device, switching front/rear, collapsing a screen, opening a close-up or returning to Bridge preserves its instance ID, state and routing. Fullscreen is another presentation of the existing editor. Store host layout separately from the plugin's own state.

Connected pages act on the shared project and owner engine. Standalone pages own local instances and can audition audio independently. Joining an existing session or creating a standalone copy must state which instance/project becomes active; navigation must not silently duplicate it. Closing the engine-owner page is a session-lifecycle event, not an editor-close operation, and needs its own recovery design.

## GUI acceptance walkthroughs — pending

- [ ] Place one WAM instrument, one WAM effect and WebCLAP equivalents in separate shells; label all examples as concepts until qualified.
- [ ] Verify every visual workspace is housed in a rack display and every effect has an individually selectable slot.
- [ ] Open, resize, collapse and expand an editor without changing its preset, routing or processor identity.
- [ ] Close/reopen the editor while processing continues; remove the device through a distinct action with the routing preview and undo specified in RACK_INTERACTIONS.
- [ ] Move a rack device without changing its signal order; deliberately reroute it through rear ports or Connections.
- [ ] Follow the same selected instance between the rack overview and close-up page; document any custom-editor cross-page limitation.
- [ ] Check fixed-size, wide and tall plugin layouts; exercise small-screen scrolling, pointer gestures, text entry, keyboard focus and plain-screen mode.
- [ ] Walk through loading, unsupported build, unavailable editor, missing assets, disconnected Bridge, suspended audio and restored-project states.
- [ ] Confirm active glow follows the state table while standalone tools remain useful with a dark Bridge connection.

These are design and future qualification gates. This document does not demonstrate real plugin rendering or audio behavior.
