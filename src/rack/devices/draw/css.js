// Device-front stylesheet (silkscreen extras, VFD readouts, scene colours, knob numerals, key glyphs,
// rails). The rack's own rack.css (WS-B) stays untouched; this sheet only adds `.dwb-dev-*` classes and the
// `.dwb-scene` layer colours, injected once per document (constructable stylesheet when available, a
// <style> element otherwise). All sizes follow the cabinet scale `--mm`. MIT licence.

/** The stylesheet text (exported for tests). */
export const DEVICE_CSS = String.raw`
/* ---- scenes (screens): colours come from the screen tint */
.dwb-screen { --sc-ink: #e8e4da; --sc-dim: rgba(232,228,218,.2); --sc-hot: #fff; --sc-warn: #ffb21a; --sc-bad: #ff3b30; }
.dwb-screen[data-tint="cyan"] { --sc-ink: #6fe3ff; --sc-dim: rgba(111,227,255,.2); --glass: #03161a; }
.dwb-screen[data-tint="amber"] { --sc-ink: #ffb02e; --sc-dim: rgba(255,176,46,.2); }
.dwb-screen[data-tint="green"] { --sc-ink: #8dff4a; --sc-dim: rgba(141,255,74,.18); }
.dwb-screen[data-tint="blue"] { --sc-ink: #cfe8ff; --sc-dim: rgba(207,232,255,.24); }
.dwb-screen[data-tint="stn"] { --sc-ink: #1c2a11; --sc-dim: rgba(28,42,17,.22); --sc-hot: #0b1406; }
.dwb-scene { display: block; width: 100%; height: 100%; }
.dwb-scene path { vector-effect: non-scaling-stroke; }
.dwb-scene .l-grid, .dwb-scene .l-bars, .dwb-scene .l-keysep { fill: none; stroke: var(--sc-dim); stroke-width: 1px; }
.dwb-scene .l-bars { stroke: var(--sc-ink); opacity: .5; }
.dwb-scene .l-rows { fill: var(--sc-dim); opacity: .4; stroke: none; }
.dwb-scene .l-lanes { fill: var(--sc-dim); opacity: .3; stroke: none; }
.dwb-scene .l-keyw { fill: #e8f1ef; stroke: none; }
.dwb-scene .l-keyb { fill: #0b1318; stroke: none; }
.dwb-scene .l-keysep { stroke: #7e9298; }
.dwb-scene .l-note { stroke: none; fill: var(--sc-ink); }
.dwb-scene .l-note.n0 { opacity: .5; } .dwb-scene .l-note.n1 { opacity: .78; }
.dwb-scene .l-hit { fill: var(--sc-ink); stroke: none; }
.dwb-scene .l-play { fill: none; stroke: var(--sc-hot); stroke-width: 1.6px; }
.dwb-scene .l-step { stroke: none; } .dwb-scene .l-step.off { fill: var(--sc-dim); opacity: .55; }
.dwb-scene .l-step.on { fill: var(--sc-ink); opacity: .78; } .dwb-scene .l-step.acc { fill: var(--sc-hot); }
.dwb-scene .l-trace { fill: none; stroke: var(--sc-ink); stroke-width: 1.5px; stroke-linejoin: round; stroke-linecap: round; }
.dwb-scene .l-trace.fillmark { fill: var(--sc-ink); stroke: none; }
.dwb-scene .l-fill { fill: var(--sc-ink); opacity: .16; stroke: none; }
.dwb-scene .l-marker { fill: none; stroke: var(--sc-warn); stroke-width: 1px; stroke-dasharray: 3 2; }
.dwb-scene .l-strip { fill: var(--sc-dim); stroke: none; } .dwb-scene .l-strip.on { fill: var(--sc-ink); }
.dwb-scene text { fill: var(--sc-ink); font-family: var(--mono, ui-monospace, monospace); font-weight: 700; letter-spacing: .04em; }
.dwb-scene text.dim { opacity: .62; }
.dwb-scene[data-empty="1"] .l-note, .dwb-scene[data-empty="1"] .l-hit { display: none; }
.dwb-screen__slot[data-open] { cursor: pointer; }
.dwb-screen__slot[data-open]:focus-visible { outline: 2px solid var(--select, #7cc4ff); outline-offset: -3px; }
.dwb-screen__slot[data-open]:hover .dwb-scene { filter: brightness(1.08); }

/* ---- VFD / LCD readout blocks inside a screen */
.dwb-dev-readout { position: absolute; inset: 0; display: grid; grid-auto-rows: min-content; align-content: center; justify-items: start; gap: calc(.8 * var(--mm)); padding: calc(1.6 * var(--mm)) calc(2.4 * var(--mm)); box-sizing: border-box; color: var(--sc-ink); font: 700 max(9px, calc(3.3 * var(--mm)))/1.15 var(--mono); letter-spacing: .06em; text-transform: uppercase; text-shadow: 0 0 calc(1.4 * var(--mm)) var(--sc-dim); overflow: hidden; }
.dwb-dev-r { display: block; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: clip; }
.dwb-dev-r.dim { opacity: .62; } .dwb-dev-r.big { font-size: max(15px, calc(8 * var(--mm))); letter-spacing: .1em; line-height: 1; }
.dwb-dev-r.warn { color: var(--sc-warn); } .dwb-dev-r.bad { color: var(--sc-bad); }
.dwb-dev-vfdgrid { position: absolute; inset: 0; display: grid; align-content: center; gap: calc(1 * var(--mm)) calc(3 * var(--mm)); padding: calc(1.5 * var(--mm)) calc(2.4 * var(--mm)); box-sizing: border-box; color: var(--sc-ink); }
.dwb-dev-vfdgrid .dwb-seg { background: transparent; box-shadow: none; padding: 0; justify-self: start; width: max(calc(var(--digits) * 12 * var(--mm)), calc(var(--digits) * 18px)); }
.dwb-dev-vfdrow[data-split] { justify-content: space-between; flex-wrap: nowrap; width: 100%; }
.dwb-dev-vfdrow .name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; padding-block: .2em; margin-block: -.2em; }
/* The Bridge display takes whatever width the rack leaves it: the bar/beat counter must never be cut off, so a narrow display drops the secondary fields instead of wrapping past its glass. */
.dwb-cabinet[data-layout="rack"] .dwb-unit[data-kind="bridge"] .dwb-screen { flex: 1 1 auto; width: auto; min-width: calc(98 * var(--mm)); max-width: calc(var(--w) * var(--mm)); aspect-ratio: auto; height: calc(var(--h) * var(--mm)); }
.dwb-unit[data-kind="bridge"] .dwb-screen__slot { container-type: inline-size; }
.dwb-unit[data-kind="bridge"] .dwb-dev-vfdgrid .dwb-seg { margin-bottom: calc(1.6 * var(--mm)); }
/* These wide screens give up a little width before the column beside them is cut by the panel edge. */
.dwb-cabinet[data-layout="rack"] .dwb-unit:is([data-kind^="plugin-"], [data-kind="arranger"], [data-kind="audio-editor"]) .dwb-screen { flex: 1 1 auto; width: auto; min-width: calc(var(--w) * .8 * var(--mm)); max-width: calc(var(--w) * var(--mm)); }
@container (max-width: 205px) { .dwb-dev-vfdgrid [data-wide] { display: none; } }
.dwb-dev-vfdrow[data-rule] { border-top: 1px solid var(--sc-dim); padding-top: calc(1 * var(--mm)); width: 100%; }
.dwb-dev-vfdrow[data-big] { font-size: max(11px, calc(4.6 * var(--mm))); }
.dwb-dev-vfdrow { display: flex; flex-wrap: wrap; gap: calc(.6 * var(--mm)) calc(2 * var(--mm)); align-items: baseline; font: 700 max(9px, calc(3 * var(--mm)))/1.1 var(--mono); letter-spacing: .06em; text-transform: uppercase; text-shadow: 0 0 calc(1.3 * var(--mm)) var(--sc-dim); }
.dwb-dev-vfdrow span { white-space: nowrap; }
.dwb-dev-vfdrow .dim { opacity: .62; } .dwb-dev-vfdrow .warn { color: var(--sc-warn); } .dwb-dev-vfdrow .bad { color: var(--sc-bad); }

/* ---- printed knob numerals and sub-panels */
.dwb-dev-decorated { padding: calc(3.2 * var(--mm)); }
.dwb-dev-ticks { position: absolute; inset: 0; pointer-events: none; color: rgba(var(--ink-rgb), .9); }
.dwb-dev-ticks i { position: absolute; left: var(--x); top: var(--y); transform: translate(-50%, -50%); font: 800 max(7.5px, calc(2.1 * var(--mm)))/1 var(--font); font-style: normal; letter-spacing: .02em; text-transform: uppercase; white-space: nowrap; }
.dwb-dev-ticks[data-size="s"] i { font-size: max(7px, calc(1.8 * var(--mm))); }
.dwb-dev-sub { --ink: #e9e4d6; --ink-rgb: 233,228,214; --legend: #e9e4d6; background: linear-gradient(180deg, #232427, #0d0e10); border-radius: calc(1.4 * var(--mm)); box-shadow: inset 0 1px 0 rgba(255,255,255,.1), inset 0 0 0 1px #000, 0 1px 0 rgba(255,255,255,.4), 0 calc(.6 * var(--mm)) calc(1 * var(--mm)) rgba(0,0,0,.35); padding: calc(1.6 * var(--mm)) calc(1.8 * var(--mm)) !important; }
.dwb-dev-sub::before { display: none !important; }
.dwb-dev-sub .dwb-caption { color: var(--accent, #e9e4d6); }
.dwb-dev-inset { background: linear-gradient(180deg, rgba(0,0,0,.28), rgba(0,0,0,.12)); border-radius: calc(1 * var(--mm)); box-shadow: inset 0 1px 2px rgba(0,0,0,.55), 0 1px 0 rgba(255,255,255,.12); padding: calc(1.2 * var(--mm)) calc(1.6 * var(--mm)); }

/* ---- bracketed captions (group legends with end ticks, like real silkscreen) */
.dwb-panel[data-dev] .dwb-caption::before, .dwb-panel[data-dev] .dwb-caption::after { height: calc(1.2 * var(--mm)); min-height: 3px; background: none; border: 1px solid currentColor; border-top: 0; opacity: .55; }

/* ---- key glyphs */
.dwb-btn .dwb-dev-glyph { position: absolute; left: 50%; top: 50%; width: 52%; height: 62%; transform: translate(-50%, -50%); fill: var(--ki, #efeee8); pointer-events: none; }
.dwb-btn[data-disabled="1"] { opacity: .42; cursor: not-allowed; filter: saturate(.5); }
.dwb-btn[data-shape="rocker"] .dwb-dev-glyph { display: none; }

/* ---- LED rows, chips, rails */
.dwb-dev-ledrow { display: grid; grid-template-columns: repeat(var(--cols, 8), auto); gap: calc(1.4 * var(--mm)) calc(1.8 * var(--mm)); justify-items: center; }
.dwb-dev-ledcell { display: flex; flex-direction: column; align-items: center; gap: calc(.5 * var(--mm)); }
.dwb-dev-ledcell > i { font: 800 max(8px, calc(1.9 * var(--mm)))/1 var(--font); font-style: normal; color: var(--legend, var(--ink)); letter-spacing: .02em; }
.dwb-dev-chip { display: inline-flex; align-items: center; gap: calc(1 * var(--mm)); font: 800 max(8px, calc(2.3 * var(--mm)))/1 var(--font); letter-spacing: .03em; text-transform: uppercase; color: var(--legend, var(--ink)); white-space: nowrap; }
.dwb-dev-chip > i { flex: none; width: max(6px, calc(2 * var(--mm))); height: max(6px, calc(2 * var(--mm))); border-radius: 50%; background: #2a2c2f; box-shadow: inset 0 0 0 1px rgba(0,0,0,.6), 0 1px 0 rgba(255,255,255,.18); }
.dwb-dev-chip[data-state="on"] > i { background: radial-gradient(circle at 36% 30%, #fff 0 9%, #3dff7a 40%, #0b7a2e); box-shadow: 0 0 0 1px #0c0c0e, 0 0 6px #3dff7a, 0 0 14px rgba(61,255,122,.5); }
.dwb-dev-chip[data-state="warn"] > i { background: radial-gradient(circle at 36% 30%, #fff 0 9%, #ffb21a 40%, #8a5200); box-shadow: 0 0 0 1px #0c0c0e, 0 0 6px #ffb21a; }
.dwb-dev-chip[data-state="bad"] > i { background: radial-gradient(circle at 36% 30%, #fff 0 9%, #ff3b30 40%, #8a0f08); box-shadow: 0 0 0 1px #0c0c0e, 0 0 6px #ff3b30; }
.dwb-dev-rail { display: flex; align-items: stretch; gap: calc(1 * var(--mm)); max-width: 100%; min-width: 0; overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; scroll-snap-type: x proximity; scrollbar-width: thin; padding-bottom: 2px; }
.dwb-dev-rail:focus-visible { outline: 2px solid var(--select, #7cc4ff); outline-offset: 1px; }
.dwb-dev-strip { flex: none; display: flex; flex-direction: column; align-items: center; justify-content: space-between; gap: calc(1.2 * var(--mm)); padding: calc(1 * var(--mm)) calc(1.2 * var(--mm)); scroll-snap-align: start; border-radius: calc(.8 * var(--mm)); background: linear-gradient(180deg, rgba(255,255,255,.035), rgba(0,0,0,.12)); box-shadow: inset 0 0 0 1px rgba(255,255,255,.06); }
.dwb-dev-strip__name { font: 800 max(8px, calc(2.2 * var(--mm)))/1 var(--font); letter-spacing: .08em; text-transform: uppercase; color: var(--legend, var(--ink)); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dwb-dev-strip__row { display: flex; align-items: flex-end; gap: calc(1 * var(--mm)); }
.dwb-dev-strip__btns { display: flex; flex-direction: column; gap: calc(1.1 * var(--mm)); align-items: center; }
.dwb-dev-strip[data-color] .dwb-dev-strip__stripe { background: var(--stripe); }
.dwb-dev-strip__stripe { width: 100%; height: calc(1.1 * var(--mm)); min-height: 2px; border-radius: 1px; }

/* ---- plates, stickers, labels */
.dwb-dev-plate { padding: calc(.7 * var(--mm)) calc(1.6 * var(--mm)); border-radius: calc(.5 * var(--mm)); background: linear-gradient(180deg, #f2ecd8, #ddd2b0); color: #2a2418; font: 800 max(8px, calc(2.2 * var(--mm)))/1.05 var(--font); letter-spacing: .12em; text-transform: uppercase; box-shadow: 0 1px 1px rgba(0,0,0,.45), inset 0 0 0 1px rgba(0,0,0,.12); }
.dwb-dev-sticker { padding: calc(.5 * var(--mm)) calc(1.2 * var(--mm)); background: #e8c733; color: #1a1500; font: 800 max(8px, calc(2 * var(--mm)))/1 var(--font); letter-spacing: .1em; border-radius: calc(.4 * var(--mm)); transform: rotate(-3deg); box-shadow: 0 1px 1px rgba(0,0,0,.4); }
.dwb-dev-engrave { font: 800 max(8px, calc(2.4 * var(--mm)))/1.1 var(--font); letter-spacing: .14em; text-transform: uppercase; color: var(--legend, var(--ink)); opacity: .92; }
.dwb-dev-stack { display: flex; flex-direction: column; align-items: center; gap: calc(1.4 * var(--mm)); }
.dwb-dev-row { display: flex; align-items: flex-end; justify-content: center; gap: calc(1.6 * var(--mm)); flex-wrap: wrap; }
.dwb-dev-keygrid { display: grid; grid-template-columns: repeat(var(--cols, 5), auto); gap: calc(1.8 * var(--mm)) calc(1.4 * var(--mm)); align-items: end; justify-items: center; }
.dwb-dev-rocker-plate { padding: calc(1.2 * var(--mm)); border-radius: calc(1.4 * var(--mm)); background: linear-gradient(180deg, #0b0c0d, #1b1c1e); box-shadow: inset 0 0 0 1px #000, 0 1px 0 rgba(255,255,255,.18), inset 0 calc(.6 * var(--mm)) calc(1 * var(--mm)) rgba(0,0,0,.7); }
/* Fixed sizes only: percentage padding in this content-sized row overlapped in one engine and widened the whole unit in another. */
.dwb-dev-outlet { --outlet: max(13px, calc(6.6 * var(--mm))); box-sizing: border-box; width: var(--outlet); height: var(--outlet); border-radius: 22%; background: radial-gradient(circle at 50% 38%, #262729, #050506 72%); box-shadow: inset 0 0 0 1px #000, 0 1px 0 rgba(255,255,255,.2); display: flex; align-items: center; justify-content: center; gap: calc(.22 * var(--outlet)); }
.dwb-dev-outlet::before, .dwb-dev-outlet::after { content: ""; flex: none; width: calc(.11 * var(--outlet)); height: calc(.44 * var(--outlet)); background: #6b7078; border-radius: 1px; }
.dwb-dev-outlet[data-on="1"] { box-shadow: inset 0 0 0 1px #000, 0 0 0 calc(.5 * var(--mm)) #3dff7a, 0 0 calc(2.4 * var(--mm)) rgba(61,255,122,.7); }
.dwb-dev-outlet[data-on="1"]::before, .dwb-dev-outlet[data-on="1"]::after { background: #c9ced6; }
.dwb-dev-grille { flex: none; width: calc(var(--w, 30) * var(--mm)); height: calc(var(--h, 10) * var(--mm)); border-radius: calc(1 * var(--mm)); background: repeating-linear-gradient(90deg, #040405 0 calc(.9 * var(--mm)), #202225 calc(.9 * var(--mm)) calc(1.8 * var(--mm))); box-shadow: inset 0 0 0 1px #000, 0 1px 0 rgba(255,255,255,.14); }

.dwb-panel[data-dev] .dwb-legend { letter-spacing: .03em; font-size: max(8px, calc(2.5 * var(--mm))); }
.dwb-cabinet:not([data-layout="compact"]) .dwb-dev-row[data-fit] { flex-wrap: nowrap; }
.dwb-dev-open { position: absolute; inset: 0; z-index: 3; margin: 0; padding: 0; border: 0; background: transparent; cursor: pointer; border-radius: inherit; }
.dwb-dev-open:hover { background: rgba(255,255,255,.04); }
.dwb-dev-open:focus-visible { outline: 2px solid var(--select, #7cc4ff); outline-offset: -3px; }

@media (forced-colors: active) { .dwb-dev-chip > i, .dwb-dev-outlet { forced-color-adjust: none; } }
`;

/**
 * Inject the device stylesheet once per document.
 * @param {Document} [doc]
 * @returns {boolean} true when the sheet is present afterwards
 */
export function ensureDeviceStyles(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return false;
  if (doc.getElementById('dwb-devices-css')) return true;
  const style = doc.createElement('style');
  style.id = 'dwb-devices-css';
  style.textContent = DEVICE_CSS;
  (doc.head ?? doc.documentElement).append(style);
  return true;
}
