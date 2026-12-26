# Rack UI (`src/rack/ui`)

Photo-real, pure DOM / SVG / CSS rack for the dæwæb Rack: ear-and-screw faceplates, knobs, faders, keys,
LCDs, seven-segment readouts, LED ladders, screens, typed jacks with recessed rear pads, sagging patch
cables, a CSS 3D FRONT / REAR flip and the road-case chrome around three cabinets. No bitmaps, no
dependencies, no bundler. MIT licence.

This file is the API reference for whoever writes a device faceplate. Nothing here talks to the audio
engine: every change goes out through the `dispatch(command)` you hand to `RackView`.

| File | What it is |
| --- | --- |
| `kit.js` | Component factories (`knob`, `fader`, `button`, `led`, `lcd`, `segment`, `ladder`, `screen`, `jack`, `legend`, `caption`, `nameplate`, `screw`, `ear`, `vents`), `h` / `s` element helpers, shared SVG defs. Re-exports `panel`, `rearPanel`, `blankPanel`, `placeholderPanel`. |
| `panel.js` | `panel(spec)` front faceplate from a data spec, `rearPanel(...)`, `blankPanel`, `placeholderPanel`. |
| `model.js` | Pure logic, no DOM (value math, spec validation, layout wiring, move stops, rear port grouping, cable geometry). Unit-tested in `tests/rack-ui-model.test.js`. |
| `chassis.js` | `RackView`: cabinets, units, flip, drag / keyboard move, device menu, dock, selection. |
| `cables.js` | `CableLayer`: SVG cables, drag / tap / keyboard patching. |
| `connections.js` | `ConnectionsPanel`: the same cable graph as an accessible table + add form. |
| `closeup.js` | `CloseupManager`: iframe close-up overlay with the `{source:'dwb-embed'}` message protocol. |
| `rack.css` | All styling. One stylesheet: `<link rel="stylesheet" href="/src/rack/ui/rack.css">`. |

Dev gallery: `tests/rack-gallery.html` (`?demo=kit`, `?demo=panels`, default = the whole rack,
`&view=rear`, `&plain=1`, `&contrast=high`, `&motion=reduce`, `&dense=1`). Browser QA:
`python3 scripts/rack-ui-qa.py`.

## 1. Quick start

```js
import { RackView } from './src/rack/ui/chassis.js';
import { panel } from './src/rack/ui/kit.js';
import { RackHistory } from './src/rack/core/rack-state.js';

const history = new RackHistory(createDefaultRack());
let live = { meters: {}, status: {}, telemetry: {} };            // real analyser data only
const view = new RackView(document.getElementById('root'), {
  getState: () => history.state,
  dispatch(cmd, meta) { const r = history.apply(cmd, meta); view.update(history.state, live); return r; },
  renderFront(device, ctx) { return FRONTS[device.kind]?.(device, ctx) ?? null; },  // null -> placeholder panel
  onAction(device, action, value) { /* panel buttons: { type:'button', action } */ },
  onOpen(device, descriptor) { /* "Open close-up" menu entry, shown for kinds with descriptor.tool */ },
});
view.update(history.state, live);
// each animation frame with fresh meters: view.update(history.state, live)  (cheap: keyed diff)
```

`root` becomes `.dwb-rack` (grid, `100dvh`, safe-area padding). Give it no other content.

## 2. Panel spec

`panel(spec)` validates and bounds the spec (`normalizeSpec`; throws `TypeError` on hostile or oversized
input) and returns `div.dwb-panel` (the faceplate **with** its two rack ears). The same spec renders the
rack layout (real 19 inch proportions) and the compact layout (phones: sections wrap, controls grow).

```js
panel({
  units: 2,                     // 1..6 rack units (44.45 mm each); height = units * 44.45 - 0.79 mm
  name: 'Contour', model: 'EQ-3', deviceId: 'eq',      // nameplate (name over model); deviceId labels jacks
  theme: { finish: 'black', accent: '#36d1c4', legend: '#e9f7f5' },
  power: false,                 // opt-in power rocker (ears already carry the power / bypass lamp)
  sections: [ { caption, grow, wrap, align, items: [ ... ] } ],
});
```

| Field | Values | Notes |
| --- | --- | --- |
| `theme.finish` | `black` `steel` `champagne` `olive` `teal` `white` | Brushed / grained SVG textures. Ink colour follows the finish. |
| `theme.accent` | `#rgb` / `#rrggbb` / named | Value arcs, nameplate colour. Anything else is dropped. |
| `theme.legend` | same | Silkscreen colour override. |
| section `caption` | text, 40 chars | Printed as a rule with centred text under the section. |
| section `grow` | 0..12 | Share of spare width (default 0; sections holding a `screen` default to 1). |
| section `align` | `start` `center` `end` | Vertical alignment of items; default `end` so legends share a baseline. |
| section `wrap` | boolean | Let the items wrap inside the section. |

Limits: 24 sections, 64 items per section, 600 items per panel, 64 chars of text. Keys `__proto__`,
`constructor`, `prototype` are rejected. Control characters are stripped (LCD text keeps `\n`).
Sizes are in **millimetres of the real faceplate**; the chassis scales them with `--mm` (section 6).

### Items

All items accept `type`, `label`, `id` (lookup in `el.dwb.byId`), `title` (tooltip) and, where they
change a value, `param`. A control with a `param` emits `input` events (section 4).

| `type` | Fields (default) | Notes |
| --- | --- | --- |
| `knob` | `param`, `label`, `size` mm (12), `style` `skirt` `pointer` `chicken` `encoder` `rubber`, `cap` `black` `silver` `gold` `white` `red` `blue`, `ring` (true), `min` `max` `step` `initial` `unit` `curve` (`lin`/`log`) `options[]`, `value` | Vertical drag (200 px = full range, 160 on touch), Shift = x0.1, wheel, arrows / PageUp / PageDown / Home / End, Delete = default, double click / Enter / F2 / long press = typed entry (`2k`, `75%`, option names). `role=slider`. |
| `fader` | `param`, `label`, `throw` mm (40), `horizontal`, `cap` `white` `black` `red` `blue` `amber` `green`, range fields as knob | Same keys and pointer rules. |
| `button` | `param` or `action`, `label`, `mode` `momentary` `toggle`, `shape` `rubber` `round` `rocker` `square`, `key` `grey` `black` `red` `white` `blue` `amber`, `led` (`true` = green, or a colour), `legend` `cap` `above` `below`, `w` `h` mm, `on` | Momentary emits 1 on press, 0 on release. Toggle uses `aria-pressed`. |
| `power` | `led`, `on` | Rocker with `param:'power'` (the chassis turns it into `bypass`). |
| `led` | `color` `red` `green` `amber` `blue` `white` `cyan`, `size` mm (3.2), `on`, `bind` | |
| `lcd` | `cols` (16) `rows` (2), `tint` `stn` `blue` `amber` `vfd` `red` `green`, `text` (`\n` = new row), `bind` | 5x7 dot matrix. Text is mirrored for screen readers. |
| `segment` | `digits` (3), `color`, `text` (`.` attaches to the previous digit), `bind` | Seven-segment with ghost segments, right aligned. |
| `ladder` | `segments` (12), `horizontal`, `rangeDb` (42), `scale` `db` `linear`, `label`, `bind` | Green to -6 dBFS, amber to -1, red above; 1.5 s peak hold. Shows only what you set. |
| `screen` | `w` `h` mm (80 x 40), `kind` `lcd` `crt` `vfd` `plain`, `tint` | Bezel + glass + a `slot` you fill (canvas, SVG, your own DOM). `el.dwb.byId.get(id).mount(node)`. |
| `jack` | `param` (port id), `portType` `audio` `midi` `link` `cv`, `dir` `in` `out`, `shape` `trs` `xlr` `rca` `din5` `mini` `rj` `bnc` | A patchable jack on the front. Cables find it through `data-device` / `data-port`. |
| `legend` / `nameplate` | `text` | Silkscreen text. |
| `vents` | `w` `h` mm | Slot vents. |
| `spacer` | `w` `h` mm | Empty space. |

`bind` connects an item to live data: `meter.peak`, `meter.rms`, `telemetry.<key>`, `status.<key>`.
The chassis passes `live` to `el.dwbLive(live, deviceId)` when the unit's own readings changed (see section 4).

## 3. Two complete examples

### 3.1 EQ: three knobs and a screen

```js
import { panel } from './src/rack/ui/kit.js';

export const EQ_SPEC = {
  units: 2, name: 'Contour', model: 'EQ-3', theme: { finish: 'black', accent: '#36d1c4' },
  sections: [
    { caption: 'Shelves', items: [
      { type: 'knob', param: 'low',  label: 'Low',  min: -12, max: 12, step: 0.5, initial: 2,   unit: ' dB', cap: 'silver', size: 14 },
      { type: 'knob', param: 'high', label: 'High', min: -12, max: 12, step: 0.5, initial: 1.5, unit: ' dB', cap: 'silver', size: 14 } ] },
    { caption: 'Mid', items: [
      { type: 'knob', param: 'mid', label: 'Gain', min: -12, max: 12, step: 0.5, initial: -3, unit: ' dB', cap: 'silver', size: 18 } ] },
    { caption: 'Response', grow: 1, items: [
      { type: 'screen', id: 'curve', w: 120, h: 48, kind: 'lcd', tint: 'dark', label: 'EQ response' } ] },
    { caption: 'Level', items: [
      { type: 'ladder', segments: 10, label: 'In', bind: 'meter.peak' }, { type: 'power' } ] },
  ],
};

export function renderEq(device, ctx) {
  const el = panel({ ...EQ_SPEC, deviceId: device.id });            // ears, screws, nameplate included
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'width:100%;height:100%;display:block';
  el.dwb.byId.get('curve').mount(canvas);                            // the screen slot
  const draw = params => drawResponse(canvas, params);               // your own canvas code
  el.dwb.update(device, ctx.live);                                   // knobs <- device.params
  draw(device.params);
  const base = el.dwbUpdate;
  el.dwbUpdate = (next, live) => { base(next, live); draw(next.params); };   // chassis calls this on state change
  return el;
}
```

What the chassis does with it: dragging **Low** emits `input {param:'low', value}`, the chassis
dispatches `{type:'setParam', id:device.id, param:'low', value}` (coalesced into one undo step per
drag) and, once the state changes, calls `el.dwbUpdate(device, live)` so every control and your canvas
follow. `param` names must exist in the kind descriptor (`src/rack/core/device-kinds.js`), otherwise
the event is ignored. The **power** rocker becomes `bypass`.

### 3.2 Keyboard-style sequencer with a big screen

```js
export const SEQ_SPEC = {
  units: 4, name: 'Phrase Canvas', model: 'PC-4', theme: { finish: 'black', accent: '#6fe3ff', legend: '#6fe3ff' },
  sections: [
    { caption: 'Tools', items: [
      { type: 'button', action: 'tool-select', label: 'Select', mode: 'toggle', led: 'red', on: true, w: 12, h: 8 },
      { type: 'button', action: 'tool-draw',   label: 'Draw',   mode: 'toggle', led: 'red', w: 12, h: 8 },
      { type: 'button', action: 'tool-erase',  label: 'Erase',  mode: 'toggle', led: 'red', w: 12, h: 8 } ] },
    { caption: 'Grid', items: [
      { type: 'knob', param: 'snap', label: 'Snap', min: 0, max: 5, step: 1, initial: 2, options: ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32'], size: 12, cap: 'silver' },
      { type: 'knob', param: 'velocity', label: 'Velocity', min: 1, max: 127, step: 1, initial: 100, size: 12, cap: 'silver' } ] },
    { caption: 'Phrase', grow: 3, items: [
      { type: 'screen', id: 'roll', w: 290, h: 150, kind: 'crt', tint: 'cyan', label: 'Piano roll' } ] },   // the big screen
    { caption: 'Transport', items: [
      { type: 'button', action: 'rec',  label: 'Rec',  led: 'red',   key: 'red' },
      { type: 'button', action: 'play', label: 'Play', led: 'green' },
      { type: 'button', action: 'stop', label: 'Stop' } ] },
    { caption: 'Data', items: [
      { type: 'knob', param: 'data', label: 'Data', style: 'encoder', size: 24, min: 0, max: 100, step: 1, initial: 40 } ] },
  ],
};

export function renderSequencer(device, ctx) {
  const el = panel({ ...SEQ_SPEC, deviceId: device.id });
  const roll = createPianoRoll();                    // your canvas / SVG with a piano keyboard strip on the left
  el.dwb.byId.get('roll').mount(roll.element);       // the screen's slot gets the roll; pointer events reach it
  return el;                                         // buttons with `action` reach RackView's onAction(device, action, value)
}
```

`tests/rack-gallery.html?demo=panels` renders both specs (the sequencer with a drawn keyboard strip and
notes). The screen `slot` is plain DOM: put an interactive piano roll in it and handle its pointer events
yourself. `screen.setPlain(true)` (or the `plain` theme) swaps the glass for a flat high-contrast panel.

## 4. Events and update protocol

Every component fires bubbling `CustomEvent`s on its element:

* `input` while the value changes, `change` when a gesture ends. `detail = { param, value, norm, source }`
  (`action` is present for buttons declared with `action`).
* The chassis listens on the root: `input` with a `param` declared in the kind -> `setParam`
  (`meta = {label, coalesce:'param:<id>:<param>', coalesceMs:600}`, so a drag without a pause of 600 ms is one undo step and a later gesture is another);
  `param:'power'` -> `bypass`; `action` -> `opts.onAction(device, action, value)` and a `dwb-action`
  `CustomEvent {id, action, value}` on the root.

Element protocol of what `renderFront` returns (`panel()` implements all of it for you):

| Member | Meaning |
| --- | --- |
| `el.dwb = { model, controls, byId, set(param, value), setMany(params), update(device, live), live(live, id), destroy() }` | Handle for your code. |
| `el.dwbUpdate(device, live)` | Called when `device.params`, `bypassed` or `name` changed (keyed diff, only for that unit). |
| `el.dwbLive(live, id)` | Called by `RackView.update(state, live)` when `live.telemetry[id]`, `live.meters[id]` or `live.status[id]` changed. A unit also gets it for 2 s after its last change or input, and at least once a second. |
| `ctx` passed to `renderFront(device, ctx)` | `{state, device, descriptor, dispatch(cmd, meta), setParam(param, value), compact, live}` |

`RackView.update` runs ten times a second, so nothing may be written that did not change: the kit's `set()` methods
compare first, and `dom.js` has `setText`, `setAttr`, `setProp` and `setStyle` for your own elements.

If `renderFront` returns something that is not a `.dwb-panel`, the chassis wraps it in a black panel
with ears. If it returns `null` or throws, `placeholderPanel` is shown and the error is logged and
announced; the unit stays movable, flippable and removable.

## 5. Kit factories

All return `{ el, ... }` objects. `set(value, {silent})`, `get()`, `on(type, fn)` and `destroy()`
are common to the controls. Sizes in mm.

```js
import { knob, fader, button, led, lcd, segment, ladder, screen, jack, legend, caption, nameplate,
         screw, ear, vents, h, s, ensureDefs, icon } from './src/rack/ui/kit.js';

knob({ param, label, size, style, cap, ring, min, max, step, initial, unit, curve, options, value, def, labelPos, format })
fader({ param, label, throw, horizontal, cap, min, max, step, initial, unit, curve, options, value })
button({ param, action, label, mode, shape, key, led, legend, w, h, on })
led({ color, on, size, label })
lcd({ cols, rows, tint, text, label })            // .set(text)
segment({ digits, color, text, label })           // .set('12.5')
ladder({ segments, horizontal, rangeDb, scale, label })   // .set(level 0..1, peak?)
screen({ w, h, kind, tint, label })               // .slot, .mount(node), .setPlain(bool)
jack({ device, port, label, name, type, shape, dir, channel, sidechain, connected })   // .jack, .setConnected(on, colour)
```

`h(tag, attrs, ...kids)` and `s(...)` (SVG) build elements: strings become text nodes, `style` takes an
object (custom properties allowed), `undefined` / `null` attributes are skipped. Never pass markup.

## 6. Scaling, compact layout and hit areas

* **One scale, `--mm`**: every size is `calc(N * var(--mm))` where `--mm` (a length, px per millimetre) is
  set per cabinet by the chassis. Rack mode: `mm = min(unitPx / 44.45, innerWidth / 482.6)`; spare width
  goes to `grow` sections. Compact (a cabinet narrower than 640 px): `mm = clamp(innerWidth / 168, 1.4, 3.4)`
  and units grow taller; sections wrap. Design a faceplate for **168 mm** (compact) *and* 482.6 mm (rack).
* Ears are 15.875 mm, never narrower than 26 px (44 px compact) so the controls on them stay usable.
* **Hit areas**: knobs, faders, buttons and jacks have a transparent `.dwb-hit` of 24 px on fine pointers
  and 44 px on coarse pointers and in the compact layout (`--hit`). On a dense rack-mode rear panel
  neighbouring jacks are closer than the hit size, so the cable layer picks the jack whose centre is
  nearest to the pointer instead of trusting the element under it. This is a deliberate deviation from
  "44 px everywhere": 44 px targets cannot fit next to each other at 1.2 px per mm.
* Labels are real text with a minimum font size (9 px legends, 8 px captions); the nominal size follows `--mm`.

## 7. Rear panels

```js
import { rearPanel } from './src/rack/ui/kit.js';
const el = rearPanel(kindDescriptor, deviceState, cableIndex /* indexCables(state) */, { state, number: 3, mirrorFront: true });
```

Generated from the kind's `ports`: Reason-style recessed pads per group (Session, Sync / clock,
Sequencer control, Modulation input, Gate / CV output, MIDI, Sidechain, Audio input / output), stereo
ports as two adjacent L / R jacks on one port, name tape, unit number, vents, IEC inlet and cord (3U and
up also get the warning and serial labels). Ports with `side:'front'` are **mirrored** on the rear, in pads
captioned "(front)", so every cable end is reachable in the rear view. `el.dwbJacks` lists the jacks;
`el.dwbUpdate(device, live, cableIndex, state)` repaints plugs and cable colours. Override a kind's rear with
`renderRear(device, ctx)` in the `RackView` options.

## 8. RackView

`new RackView(root, opts)`; `opts`: `getState`, `dispatch(cmd, meta)`, `renderFront(device, ctx)` (required),
`renderRear(device, ctx)`, `onAction`, `onOpen`, `theme {plain, contrast:'high', motion:'reduce'}`,
`dock` (default true), `hotkeys` (default true).

| Member | |
| --- | --- |
| `update(state, live?)` | Keyed diff. Unchanged devices keep their DOM; param-only changes call `dwbUpdate`. The same `state` object again only updates the units whose readings changed. |
| `setView('front'|'rear')`, `toggleView()`, `flipUnit(id)` | Global view (clears per-unit flips) / one unit. |
| `openMenu(id, anchor)`, `closeMenu(restoreFocus)`, `startKeyboardMove(id)` | |
| `toggleConnections(force?)`, `focusUnit(id)`, `announce(text)`, `setTheme(theme)` | |
| `cables` (`CableLayer`), `connections` (`ConnectionsPanel`), `layout` (last `planRack` result) | |
| `destroy()` | Removes listeners, observers and DOM. |

Commands it dispatches (all through your `dispatch`, none outside the rack contract): `setParam`,
`bypass`, `collapse`, `select`, `setView`, `flip`, `batch`, `moveDevice`, `duplicate`, `rename`,
`removeDevice` (with `closeGap`), `connect`, `disconnect`. A throwing or `{ok:false}` dispatch is caught and
spoken through the polite live region; the view never throws on a rejected command.

Keyboard (each has a visible control too): unit focus with Tab then arrows / Home / End between units,
Enter or Space select, **M** menu, **F** flip, **B** bypass, Delete remove (confirmation), **R** global
FRONT / REAR; ear handle: Enter / click menu, drag to move, **Alt+Arrows** quick move, menu Move... for
the keyboard Move mode (arrows choose the place, Enter drops, Escape cancels); jacks: arrows rove, Enter
arms an output then Enter on an input connects, Escape cancels, Delete disconnects; cables: Tab to a cable,
Enter selects, Delete removes.

Layout comes from `geometry.computeLayout` on a `ResizeObserver`: cabinets always sum to the viewport
width and fill its height (blank vented filler, or scrolling at 52 px per U when the content is taller).

## 9. Cables, connections, close-up

`CableLayer({root, getState, run, announce, reducedMotion})` (owned by `RackView`): cubic cables hanging
from jack to jack (control points straight below the ends, drop `0.28 * dist + 28`, stereo = two strands,
settle animation unless reduced motion, dash pattern per signal type as a non-colour cue). `mode`:
`all` `dim` `selected` `hidden`. Patching: drag from a jack or a plug (valid targets glow, invalid ones
dim, snap radius 20 px mouse / 30 px touch), or tap an output then an input, or the keyboard.
A cable's `hit` stroke never hides a jack under it.

`ConnectionsPanel({getState, run, announce, onSelect})`: `.el` (table of Source / Destination / Type / Delete
plus an add form whose second select disables invalid destinations and says why), `update(state)`.

`CloseupManager({root, background, session, origin, timeoutMs})`: `open({tool, url, title})` returns false for
a rejected url (same origin, http(s) only, `session` charset checked), loads `?embed=1&session=...` in one
iframe, traps focus, makes `background` inert, Escape closes and focus returns to the opener, `popOut()`
opens `window.open(url, 'dwb-<tool>', 'noopener')`, after a save from a timer made in the click (WebKit opens
none from the save itself). When leaving took about a second or more it opens an unnamed window without `noopener`, which
tells whether the browser blocked it, and then calls `onBlocked(title)`. Messages `{source:'dwb-embed', type:'ready'|'close'|'title'}`
are accepted only from the live iframe window and our origin (`parseEmbedMessage`).

Closing (button, Escape inside or outside the frame, `popOut()`, a replacing `open()`, `close()`) first asks the page
through its own `beforeunload` guard. Nothing unsaved: it closes at once and `close()` returns true. Otherwise the page
gets `dwb-flush` (`detail.waitUntil(promise)`) and up to 2 s to save what it saves by itself; if work or a recording is
still unsaved, one `confirm` decides, and staying changes nothing. `close()` and `open()` then return a promise of
whether it closed / opened. `destroy()` never asks: the rack page is going away.

## 10. Accessibility and motion

Units are `role=group` with a roving tab stop; every control has a real label; knobs / faders are
sliders with `aria-valuetext`; jacks are buttons named "Mixer: Ch 1 in, left, audio input"; changes
are spoken through one polite live region. Selection is an outline, never a glow alone. Cable types
differ by dash pattern as well as colour. `prefers-reduced-motion` (or `theme.motion:'reduce'`) turns
the 3D flip into an opacity crossfade and disables the cable settle; `prefers-contrast` /
`theme.contrast:'high'` gives black faceplates with white legends; `theme.plain` swaps screens for flat
panels.

## 11. Tests

`node --test tests/rack-ui-model.test.js tests/rack-ui-kit.test.js` (pure logic, no DOM).
`python3 scripts/rack-ui-qa.py --shots <dir>` drives Chromium: seven viewports front and rear, flip,
move (mouse / touch / keyboard), patching (mouse / touch / keyboard), knobs, menu, close-up, axe-core,
frame times on the dense 3-cabinet gallery.
