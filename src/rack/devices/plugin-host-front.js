// Shared shell of the two plugin-host fronts (HX-C WebCLAP, HX-W WAM 2), built to docs/PLUGIN_CRT_SPEC.md: a
// 5U unit with a big CRT-style screen that hosts the LIVE plugin editor (the PluginController creates the
// editor inside this front's mount area; nothing here screenshots or fakes it), a nameplate with the format
// badge and instance name, a preset / state area, a status area that is separate from bypass (plugin, audio
// engine, bypass), editor controls (open, close editor, expand to full screen, collapse the unit, plain
// screen), a plugin loader (bundled catalogue, a file, a URL), the real host output trim, a MIDI-in jack and up
// to four encoders bound to the loaded plugin's own parameters. Every state in the spec table has a screen:
// empty, loading, running, editor closed, failed and unsupported (with retry), audio suspended, bypassed.
// With no data the unit says so; no activity is ever invented. `viewModel` is pure and unit-tested. MIT licence.
import { getKind } from '../core/device-kinds.js';
import { h, knob, led, lcd } from '../ui/kit.js';
import { EM_DASH, buildFront, fillSpacer, registerControls, makeKnob, mountScreen, readLive, ensureStyles, decorateKnob, marksFor } from './c2-common.js';
import { setAttr, setProp, setText } from '../ui/dom.js';

/** Actions the plugin host fronts can emit (the PluginController handles all of them). */
export const HOST_ACTIONS = Object.freeze([
  'plugin-attach', 'plugin-detach', 'plugin-load', 'plugin-load-file', 'plugin-load-url', 'plugin-unload', 'plugin-open', 'plugin-close', 'plugin-save', 'plugin-retry', 'plugin-param', 'resume-audio'
]);

const HOST_STYLE_ID = 'dwb-c2-host-style';
const MAX_URL = 2048;

const HOST_CSS = `
.c2-host { position: absolute; inset: 0; display: flex; flex-direction: column; background: var(--scr-bg); color: var(--scr-text); font-family: var(--font); overflow: hidden; }
.c2-host__banner { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 10px; background: var(--scr-warn); color: #14100a; font: 800 12px/1.2 var(--font); letter-spacing: .08em; text-transform: uppercase; z-index: 3; }
.c2-host__banner[hidden] { display: none; }
.c2-host__banner button { font: 800 11px/1 var(--font); letter-spacing: .08em; text-transform: uppercase; color: #14100a; background: rgba(255,255,255,.55); border: 1px solid #14100a; border-radius: 3px; padding: 5px 9px; cursor: pointer; min-height: 24px; }
.c2-host__banner button:focus-visible { outline: 2px solid #14100a; outline-offset: 2px; }
.c2-host__stage { position: relative; flex: 1 1 auto; min-height: 0; }
.c2-host__msg { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: center; gap: 8px; padding: 6% 8%; overflow: auto; }
.c2-host__msg[hidden], .c2-host__mount[hidden] { display: none; }
.c2-host__title { margin: 0; font: 800 clamp(14px, 2.4vw, 24px)/1.15 var(--font); letter-spacing: .14em; text-transform: uppercase; color: var(--scr-ink); }
.c2-host[data-mode="failed"] .c2-host__title { color: #ff6a5c; }
.c2-host[data-mode="unsupported"] .c2-host__title { color: var(--scr-warn); }
.c2-host__sub { margin: 0; font: 700 12px/1.3 var(--font); letter-spacing: .1em; text-transform: uppercase; color: var(--scr-dim); }
.c2-host__body { margin: 0; font: 500 14px/1.45 var(--font); color: var(--scr-text); max-width: 60ch; }
.c2-host__meta { margin: 0; font: 600 12px/1.4 var(--mono); color: var(--scr-dim); }
.c2-host__acts[hidden], .c2-host__acts > [hidden] { display: none; }
.c2-host__acts { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
.c2-host__acts button { font: 800 12px/1 var(--font); letter-spacing: .1em; text-transform: uppercase; color: var(--scr-ink); background: transparent; border: 1px solid var(--scr-ink); border-radius: 3px; padding: 8px 12px; cursor: pointer; min-height: 32px; }
.c2-host__acts button:hover { background: rgba(255,255,255,.08); }
.c2-host__acts button:focus-visible { outline: 2px solid var(--select); outline-offset: 2px; }
.c2-host__mount { position: absolute; inset: 0; overflow: auto; background: #000; }
.c2-editor { position: relative; width: 100%; height: 100%; min-height: 100%; }
.c2-host:fullscreen { width: 100vw; height: 100vh; }
.c2-side { display: flex; flex-direction: column; gap: calc(2 * var(--mm)); min-width: 0; width: calc(96 * var(--mm)); max-width: 100%; }
.c2-box { position: relative; display: flex; flex-direction: column; gap: calc(1.2 * var(--mm)); padding: calc(1.4 * var(--mm)) calc(1.8 * var(--mm)) calc(1.8 * var(--mm)); border: 1px solid rgba(var(--ink-rgb), .3); border-radius: calc(1 * var(--mm)); background: rgba(0,0,0,.18); }
.c2-box > .c2-title { margin: 0; }
.c2-row { display: flex; align-items: stretch; gap: calc(1.2 * var(--mm)); min-width: 0; }
.c2-row > .dwb-lcd { flex: 0 1 auto; min-width: 0; }
.c2-enc__slot .dwb-legend { font-size: max(8px, calc(2.1 * var(--mm))); letter-spacing: 0; }
.c2-select, .c2-url { box-sizing: border-box; flex: 1.8 1 0; min-width: 0; min-height: max(24px, calc(6.4 * var(--mm))); padding: 2px 4px; font: 700 max(10px, calc(2.6 * var(--mm)))/1.2 var(--font); color: #e9f3ff; background: #0b0d10; border: 1px solid rgba(255,255,255,.35); border-radius: 3px; letter-spacing: .03em; text-overflow: ellipsis; }
.c2-select:focus-visible, .c2-url:focus-visible { outline: 2px solid var(--select); outline-offset: 1px; }
.c2-url[aria-invalid="true"] { border-color: #ff6a5c; box-shadow: 0 0 0 1px #ff6a5c; }
.c2-select:disabled { opacity: .55; }
.c2-key { box-sizing: border-box; flex: 1 1 0; min-width: 0; min-height: max(24px, calc(6.4 * var(--mm))); padding: 0 calc(1.4 * var(--mm)); font: 800 max(9px, calc(2.3 * var(--mm)))/1 var(--font); letter-spacing: .06em; text-transform: uppercase; color: #eef1f4; background: linear-gradient(#656a72, #3b3f45); border: 1px solid #14161a; border-radius: calc(1 * var(--mm)); box-shadow: inset 0 1px 0 rgba(255,255,255,.28), 0 1px 0 rgba(0,0,0,.55); cursor: pointer; white-space: nowrap; overflow: hidden; }
.c2-key--fit { flex: 0 0 auto; padding: 0 calc(1.4 * var(--mm)); }
.c2-key:hover { background: linear-gradient(#70757d, #42464d); }
.c2-key:active { transform: translateY(1px); box-shadow: inset 0 1px 3px rgba(0,0,0,.65); }
.c2-key[aria-disabled="true"] { opacity: .42; cursor: not-allowed; transform: none; }
.c2-key[aria-pressed="true"] { background: linear-gradient(#2b2f34, #464b52); box-shadow: inset 0 1px 3px rgba(0,0,0,.7); color: var(--accent, #ffd24a); }
.c2-key:focus-visible { outline: 2px solid var(--select); outline-offset: 1px; }
.c2-enc { display: flex; align-items: flex-end; justify-content: space-between; gap: calc(.6 * var(--mm)); }
.c2-enc__slot { display: flex; flex-direction: column; align-items: center; flex: 1 1 0; min-width: 0; }
.c2-enc__ph { width: calc(9 * var(--mm)); min-width: 16px; aspect-ratio: 1; border-radius: 50%; border: 1px dashed rgba(var(--ink-rgb), .4); margin: calc(1.2 * var(--mm)) 0; }
.c2-enc__name { font: 800 max(8px, calc(2.2 * var(--mm)))/1 var(--font); letter-spacing: .06em; text-transform: uppercase; color: var(--legend, var(--ink)); opacity: .55; }
.c2-state { display: flex; flex-direction: column; gap: calc(1.4 * var(--mm)); }
.c2-state > span { display: flex; align-items: center; gap: calc(1.6 * var(--mm)); }
.c2-state i { font: normal 800 max(8px, calc(2.3 * var(--mm)))/1.15 var(--font); letter-spacing: .08em; text-transform: uppercase; color: var(--legend, var(--ink)); }
.c2-left { align-items: flex-start; gap: calc(3 * var(--mm)); }
.c2-trim { display: flex; justify-content: center; width: 100%; padding-top: calc(4 * var(--mm)); }
.c2-file { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
`;

function ensureHostStyles(doc = globalThis.document) {
  if (!doc || doc.getElementById(HOST_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = HOST_STYLE_ID;
  style.textContent = HOST_CSS;
  (doc.head ?? doc.documentElement).append(style);
}

// ------------------------------------------------------------------ pure view model

/**
 * Status record used when no controller status is available: built from the documented telemetry contract
 * (`state`, `presetName`, `params`) so a host fed only by `live.telemetry` still tells the truth.
 * @param {string} format 'WebCLAP' | 'WAM 2'
 * @param {{state?:string,presetName?:string}|null|undefined} t sanitised telemetry
 * @returns {object|null} a partial status, or null when there is no telemetry
 */
export function statusFromTelemetry(format, t) {
  if (!t || typeof t.state !== 'string') return null;
  const map = { loading: 'loading', ready: 'ready', suspended: 'ready', failed: 'failed', missing: 'failed' };
  const state = map[t.state] ?? 'empty';
  return {
    state, format, reason: t.state === 'missing' ? 'The plugin is missing: its file or catalogue entry was not found.' : t.state === 'failed' ? 'The plugin failed to load.' : '',
    code: t.state === 'missing' ? 'not-found' : t.state === 'failed' ? 'failed' : '', audio: t.state === 'suspended' ? 'suspended' : 'unknown',
    presetName: typeof t.presetName === 'string' ? t.presetName : '', editor: 'closed', params: [], name: '', vendor: '', version: '', hasGui: false, retryable: t.state === 'failed' || t.state === 'missing'
  };
}

/**
 * Everything the front shows for one status: the screen story, the three status lamps, which buttons are enabled
 * and the two preset-LCD rows. Pure, one place that encodes the PLUGIN_CRT_SPEC state table.
 * @param {object|null|undefined} status controller status (or null before any)
 * @param {{bypassed?:boolean}} device rack device
 * @param {{format?:string,presetName?:string}} [o]
 * @returns {{mode:string,title:string,sub:string,body:string,meta:string,banner:string,bannerAction:''|'resume',editorVisible:boolean,
 *   lamps:{plugin:{text:string,color:string,lit:boolean},engine:{text:string,color:string,lit:boolean},bypass:{text:string,color:string,lit:boolean}},
 *   can:{open:boolean,close:boolean,unload:boolean,retry:boolean,save:boolean,load:boolean,params:boolean},lcd:string[]}}
 */
export function viewModel(status, device, o = {}) {
  const st = status && typeof status === 'object' ? status : null;
  const format = String(st?.format || o.format || '');
  const state = st?.state ?? 'empty';
  const editor = st?.editor ?? 'closed';
  const name = String(st?.name || '').trim();
  const bypassed = device?.bypassed === true;
  const editorVisible = editor === 'open' || editor === 'params' || editor === 'opening';
  const running = state === 'ready';
  const base = { mode: state, title: '', sub: '', body: '', meta: '', banner: '', bannerAction: '' };
  let story;
  switch (state) {
    case 'loading':
      story = { ...base, title: `Loading ${name || 'plugin'}`, sub: format, body: 'Fetching, verifying and starting the plugin. This can take a few seconds.' };
      break;
    case 'failed':
      story = { ...base, title: 'Plugin failed', sub: name ? `${name} · ${format}` : format, body: `${st?.reason || 'The plugin could not be loaded.'} Its saved state is kept. Retry, or remove the plugin.`, meta: st?.code ? `code: ${st.code}` : '' };
      break;
    case 'unsupported':
      story = { ...base, title: 'Not supported here', sub: name ? `${name} · ${format}` : format, body: `${st?.reason || 'This plugin cannot run in this browser or build.'} Remove it or choose another plugin.`, meta: st?.code ? `code: ${st.code}` : '' };
      break;
    case 'ready': {
      const bits = [name ? name : 'Plugin', [st?.vendor, st?.version ? `v${st.version}` : '', format].filter(Boolean).join(' · ')];
      const meta = [`${st?.params?.length ?? 0} parameters`, typeof st?.latencySamples === 'number' ? `latency ${st.latencySamples} samples` : '', typeof st?.stateBytes === 'number' ? `stored state ${st.stateBytes} bytes` : ''].filter(Boolean).join(' · ');
      story = {
        ...base, mode: editorVisible ? 'editor' : 'running', title: bits[0], sub: bits[1],
        body: editor === 'error' ? (st?.editorNote || 'The editor failed to open.') : editor === 'opening' ? 'Opening the editor…' : editor === 'open' ? 'The editor is open.' : editor === 'params' ? 'Showing generated parameter controls: this plugin has no editor of its own.' : (st?.editorNote || (st?.hasGui === false ? 'This plugin has no editor of its own; Open shows generated parameter controls.' : 'The editor is closed. The plugin keeps processing audio. Press Open editor to show it here.')),
        meta
      };
      break;
    }
    default:
      // A stored plugin that is not running (no audio yet) is not "no plugin": say why, and let it be removed.
      if (st?.reason) story = { ...base, mode: 'empty', title: 'Plugin not started', sub: format, body: st.reason };
      else story = { ...base, mode: 'empty', title: 'No plugin loaded', sub: format, body: format === 'WAM 2' ? 'Choose a bundled plugin on the right, or paste a module URL.' : 'Choose a bundled plugin on the right, or load a .wasm / .wclap file.' };
  }
  if (st?.audio === 'suspended' && (running || state === 'loading')) { story.banner = 'Audio suspended'; story.bannerAction = 'resume'; }
  else if (bypassed && running) story.banner = 'Bypassed: the plugin is not processing audio';
  else if (st?.notice && !editorVisible) story.banner = String(st.notice);
  const lamps = {
    plugin: state === 'ready' ? { text: 'Plugin running', color: 'green', lit: true } : state === 'loading' ? { text: 'Plugin loading', color: 'amber', lit: true }
      : state === 'failed' ? { text: 'Plugin failed', color: 'red', lit: true } : state === 'unsupported' ? { text: 'Unsupported', color: 'amber', lit: true } : { text: st?.reason ? 'Not started' : 'No plugin', color: 'green', lit: false },
    engine: st?.audio === 'running' ? { text: 'Audio running', color: 'green', lit: true } : st?.audio === 'suspended' ? { text: 'Audio suspended', color: 'amber', lit: true } : { text: `Audio ${EM_DASH}`, color: 'green', lit: false },
    bypass: bypassed ? { text: 'Bypassed', color: 'amber', lit: true } : { text: 'In circuit', color: 'green', lit: false }
  };
  const loaded = state === 'ready';
  const hasPlugin = state !== 'empty' || Boolean(st?.reason);
  const bytes = st?.stateBytes;
  return {
    ...story, editorVisible, lamps,
    can: {
      open: loaded && !editorVisible, close: editorVisible, unload: hasPlugin, retry: (state === 'failed' || state === 'unsupported') && st?.retryable !== false, save: loaded && editor === 'closed',
      load: st?.busy !== true, params: loaded
    },
    lcd: [
      (name || (hasPlugin ? 'PLUGIN' : 'NO PLUGIN')).toUpperCase().replace(/[^\x20-\x7e]/g, '?').slice(0, 12).padEnd(12),
      (o.presetName || st?.presetName ? String(o.presetName || st.presetName) : typeof bytes === 'number' ? `STATE ${bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`}` : '----').toUpperCase().replace(/[^\x20-\x7e]/g, '?').slice(0, 12).padEnd(12)
    ]
  };
}

/**
 * The first four plugin parameters as encoder definitions (ranges from the plugin, never invented).
 * @param {Array<{id:string,name:string,value:number|null,min:number,max:number,def:number,unit:string}>|undefined} params
 * @returns {Array<{id:string,name:string,label:string,min:number,max:number,step:number,initial:number,unit:string,value:number}>}
 */
export function encoderDefs(params) {
  return (Array.isArray(params) ? params : []).slice(0, 4).filter(p => typeof p?.id === 'string' && p.max > p.min).map(p => ({
    id: p.id, name: String(p.name || p.id).slice(0, 32), label: String(p.name || p.id).slice(0, 5), min: p.min, max: p.max, step: Math.max((p.max - p.min) / 200, 1e-6),
    initial: Math.min(p.max, Math.max(p.min, Number.isFinite(p.def) ? p.def : p.min)), unit: p.unit || '', value: Math.min(p.max, Math.max(p.min, Number.isFinite(p.value) ? p.value : Number.isFinite(p.def) ? p.def : p.min))
  }));
}

/**
 * Signature of an encoder set: rebuild the knobs only when it changes (ids and ranges, not values).
 * @param {ReturnType<typeof encoderDefs>} defs
 * @returns {string}
 */
export function encoderSignature(defs) { return defs.map(d => `${d.id}:${d.min}:${d.max}:${d.unit}`).join('|'); }

/**
 * A user-typed URL checked for shape only (the plugin host still enforces its own trust policy).
 * @param {string} text
 * @returns {string|null} the trimmed URL, or null when it is not an http(s) URL
 */
export function cleanUrl(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length > MAX_URL) return null;
  try { const u = new URL(t); return u.protocol === 'https:' || u.protocol === 'http:' ? t : null; } catch { return null; }
}

// ------------------------------------------------------------------ the front

/**
 * Panel spec of a plugin host: status column with the MIDI-in jack, the big screen, the control column.
 * @param {{name?:string}} device
 * @param {{kind:string,model:string,badge:string,accent:string,legend:string}} cfg
 * @returns {object}
 */
export function hostSpec(device, cfg) {
  const kdef = getKind(cfg.kind);
  return {
    units: 5, name: device.name ?? kdef?.name ?? cfg.badge, model: cfg.model, theme: { finish: 'black', accent: cfg.accent, legend: cfg.legend },
    sections: [
      { align: 'center', items: [{ type: 'spacer', id: 'status', w: 34, h: 70 }, { type: 'jack', param: 'midi-in', portType: 'midi', dir: 'in', label: 'MIDI in' }] },
      { grow: 6, items: [{ type: 'screen', id: 'host', w: 206, h: 190, kind: 'crt', tint: 'dark', label: `${cfg.badge} plugin screen` }] },
      { items: [{ type: 'spacer', id: 'side', w: 96, h: 100 }] }
    ]
  };
}

/**
 * @typedef {object} HostConfig
 * @property {'plugin-wclap'|'plugin-wam'} kind
 * @property {'wclap'|'wam'} adapter
 * @property {string} model
 * @property {string} badge 'WebCLAP' | 'WAM 2'
 * @property {string} finish key of FINISHES in c2-common.js
 * @property {string} tint key of TINTS in c2-common.js
 * @property {string} accent badge colour
 * @property {string} legend silkscreen colour
 * @property {string} fileAccept <input type=file accept>
 * @property {string} fileLabel text of the file button
 */

/**
 * Build a plugin-host front.
 * @param {{device:object, live?:object, action?:Function, dispatch?:Function, setParam?:Function}} ctx
 * @param {HostConfig} cfg
 * @returns {HTMLElement}
 */
export function buildHostFront(ctx, cfg) {
  const device = ctx.device;
  const kdef = getKind(cfg.kind);
  if (!kdef) throw new Error(`${cfg.kind} descriptor missing`);
  ensureStyles();
  ensureHostStyles();
  let current = device;
  let pushed = null;
  let catalogue = [];
  let lastSignature = '';
  const spec = hostSpec(device, cfg);
  const built = buildFront(ctx, spec, {
    kind: cfg.kind, finish: cfg.finish, noLamp: true,
    onUpdate: (next, live) => { current = next; render(live); },
    onLive: live => render(live)
  });
  const { el } = built;
  const fire = built.fire;

  // ---- screen
  const scr = el.dwb.byId.get('host');
  const screenApi = mountScreen(scr, { tint: cfg.tint });
  screenApi.root.replaceChildren();
  const root = h('div', { class: 'c2-host', 'data-mode': 'empty' });
  const resume = h('button', { type: 'button', text: 'Resume audio' });
  const bannerText = h('span');
  const banner = h('div', { class: 'c2-host__banner', role: 'status', hidden: '' }, bannerText, resume);
  banner.hidden = true;
  const title = h('p', { class: 'c2-host__title' }), sub = h('p', { class: 'c2-host__sub' }), body = h('p', { class: 'c2-host__body' }), meta = h('p', { class: 'c2-host__meta' });
  const retryBtn = h('button', { type: 'button', text: 'Retry' }), removeBtn = h('button', { type: 'button', text: 'Remove plugin' });
  const acts = h('div', { class: 'c2-host__acts' }, retryBtn, removeBtn);
  const msg = h('div', { class: 'c2-host__msg', role: 'group', 'aria-label': `${cfg.badge} host status` }, title, sub, body, meta, acts);
  const mount = h('div', { class: 'c2-host__mount', hidden: '', 'aria-label': 'Plugin editor' });
  mount.hidden = true;
  root.append(banner, h('div', { class: 'c2-host__stage' }, msg, mount));
  screenApi.root.append(root);
  resume.addEventListener('click', () => fire('resume-audio'));
  retryBtn.addEventListener('click', () => fire('plugin-retry'));
  removeBtn.addEventListener('click', () => fire('plugin-unload'));

  // ---- keys: native buttons dressed as rubber keys (readable text at any unit scale, real focus, Enter / Space)
  const keys = [];
  /**
   * @param {string} label printed legend
   * @param {()=>void} onPress
   * @param {string} title
   * @returns {{el:HTMLButtonElement,setDisabled:(on:boolean,why?:string)=>void}}
   */
  function key(label, onPress, title) {
    const b = h('button', { type: 'button', class: 'c2-key', title, text: label });
    let disabled = false;
    b.addEventListener('click', () => { if (!disabled) onPress(); });
    const api = {
      el: b,
      setDisabled(on, why) { disabled = on === true; setAttr(b, 'aria-disabled', disabled ? 'true' : null); if (!disabled || why) setAttr(b, 'title', disabled ? why : title); }
    };
    keys.push(api);
    return api;
  }

  // ---- status area (separate from bypass) and the real output trim
  const lampNodes = {};
  const stateBox = h('div', { class: 'c2-state', role: 'group', 'aria-label': 'Host status' });
  for (const name of ['plugin', 'engine', 'bypass']) {
    const l = led({ color: 'green', size: 2.8, on: false });
    const text = h('i', { text: EM_DASH });
    lampNodes[name] = { l, text };
    stateBox.append(h('span', {}, l.el, text));
  }
  const trim = makeKnob(cfg.kind, 'gain', device, { label: 'Trim', size: 11, cap: 'silver' });
  decorateKnob(trim, { marks: marksFor(cfg.kind, 'gain', [[-24, '-24'], [0, '0'], [12, '+12']]).map(m => ({ ...m, radius: 1.1 })) });
  registerControls(el, [trim]);
  fillSpacer(el, 'status', h('div', { class: 'c2-stack c2-left' }, h('span', { class: 'c2-title', 'aria-hidden': 'true', text: 'STATUS' }), stateBox,
    h('span', { class: 'c2-badge', 'aria-hidden': 'true', text: cfg.badge }), h('div', { class: 'c2-trim' }, trim.el)));

  // ---- loader
  const select = h('select', { class: 'c2-select', 'aria-label': 'Bundled plugin to load' }, h('option', { value: '', text: 'Choose…' }));
  const urlInput = h('input', { class: 'c2-url', type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', maxlength: String(MAX_URL), placeholder: 'https://…', 'aria-label': 'Plugin URL' });
  const fileInput = h('input', { class: 'c2-file', type: 'file', accept: cfg.fileAccept, tabindex: '-1', 'aria-hidden': 'true' });
  fileInput.addEventListener('change', () => { const f = fileInput.files?.[0]; if (f) fire('plugin-load-file', { file: f }); fileInput.value = ''; });
  const loadBundled = () => { if (select.value) fire('plugin-load', { pluginId: select.value }); };
  const loadUrl = () => { const u = cleanUrl(urlInput.value); if (u) { urlInput.removeAttribute('aria-invalid'); fire('plugin-load-url', { url: u }); } else urlInput.setAttribute('aria-invalid', 'true'); };
  const loadKey = key('Load', loadBundled, 'Load the chosen bundled plugin');
  const goKey = key('Go', loadUrl, 'Load a plugin from the URL typed on the left');
  const fileKey = key('File…', () => fileInput.click(), `Load a plugin from a file on this computer (${cfg.fileAccept})`);
  const unloadKey = key('Unload', () => fire('plugin-unload'), 'Remove the plugin from this unit');
  urlInput.addEventListener('input', () => urlInput.removeAttribute('aria-invalid'));
  urlInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); loadUrl(); } });
  select.addEventListener('keydown', e => { if (e.key === 'Enter' && select.value) { e.preventDefault(); loadBundled(); } });
  const loaderBox = h('div', { class: 'c2-box', role: 'group', 'aria-label': 'Plugin loader' }, h('span', { class: 'c2-title', 'aria-hidden': 'true', text: 'PLUGIN' }),
    h('div', { class: 'c2-row' }, select, loadKey.el), h('div', { class: 'c2-row' }, urlInput, goKey.el), h('div', { class: 'c2-row' }, fileKey.el, unloadKey.el), fileInput);

  // ---- preset / state
  const display = lcd({ cols: 12, rows: 2, tint: 'amber', label: 'Plugin and preset', text: 'NO PLUGIN   \n----        ' });
  const storeKey = key('Store', () => fire('plugin-save'), 'Store the plugin state in the rack now. Changes are also stored on their own a moment after you make them.');
  storeKey.el.classList.add('c2-key--fit');
  const presetBox = h('div', { class: 'c2-box', role: 'group', 'aria-label': 'Preset and state' }, h('span', { class: 'c2-title', 'aria-hidden': 'true', text: 'PRESET / STATE' }), h('div', { class: 'c2-row' }, display.el, storeKey.el));

  // ---- editor controls
  const openKey = key('Open', () => fire('plugin-open'), 'Open the plugin editor on the screen');
  const closeKey = key('Close', () => fire('plugin-close'), 'Close the editor; the plugin keeps processing and its state is stored');
  const expandKey = key('Full', () => { const doc = el.ownerDocument; if (doc.fullscreenElement === root) doc.exitFullscreen?.(); else root.requestFullscreen?.(); }, 'Full: show the screen full size (Escape returns)');
  if (typeof root.requestFullscreen !== 'function') expandKey.setDisabled(true, 'Full screen is not available in this browser');
  const collapseKey = key('Fold', () => ctx.dispatch?.({ type: 'collapse', id: device.id, value: true }), 'Fold: collapse this unit to a one-unit strip (the plugin keeps running)');
  let plain = false;
  const plainKey = key('Plain', () => { plain = !plain; scr.setPlain(plain); plainKey.el.setAttribute('aria-pressed', String(plain)); }, 'Plain: crisp screen without glass, scanlines or glow');
  plainKey.el.setAttribute('aria-pressed', 'false');
  const editorBox = h('div', { class: 'c2-box', role: 'group', 'aria-label': 'Editor controls' }, h('span', { class: 'c2-title', 'aria-hidden': 'true', text: 'EDITOR' }),
    h('div', { class: 'c2-row' }, openKey.el, closeKey.el), h('div', { class: 'c2-row' }, expandKey.el, collapseKey.el, plainKey.el));

  // ---- encoders: the loaded plugin's own first four parameters
  const encRow = h('div', { class: 'c2-enc' });
  const encBox = h('div', { class: 'c2-box', role: 'group', 'aria-label': 'Plugin encoders' }, h('span', { class: 'c2-title', 'aria-hidden': 'true', text: 'ENCODERS' }), encRow);
  let encoders = [];
  encoders.signature = '';
  function buildEncoders(defs) {
    for (const e of encoders) e.knob.destroy?.();
    encoders = [];
    encRow.replaceChildren();
    for (let i = 0; i < 4; i++) {
      const d = defs[i];
      if (!d) { encRow.append(h('span', { class: 'c2-enc__slot', 'aria-hidden': 'true' }, h('span', { class: 'c2-enc__ph' }), h('span', { class: 'c2-enc__name', text: `E${i + 1}` }))); continue; }
      const k = knob({ size: 11, style: 'encoder', cap: 'silver', min: d.min, max: d.max, step: d.step, initial: d.initial, unit: d.unit, value: d.value, label: d.label });
      k.control.setAttribute('aria-label', `${d.name}, encoder ${i + 1}`);
      k.control.addEventListener('input', ev => { ev.stopPropagation(); fire('plugin-param', { id: d.id, value: ev.detail.value }); });
      encoders.push({ id: d.id, knob: k });
      encRow.append(h('span', { class: 'c2-enc__slot', title: d.name }, k.el));
    }
  }
  buildEncoders([]);

  fillSpacer(el, 'side', h('div', { class: 'c2-side' }, loaderBox, presetBox, editorBox, encBox));

  // ---- view the controller drives
  const view = {
    id: device.id,
    screen: mount,
    container() {
      mount.replaceChildren();
      const c = h('div', { class: 'c2-editor' });
      mount.append(c);
      mount.hidden = false;
      msg.hidden = true;
      return c;
    },
    release(c) { try { c?.remove(); } catch { /* already gone */ } if (!mount.firstChild) { mount.hidden = true; msg.hidden = false; } },
    size() { return { width: Math.max(0, Math.round(mount.clientWidth)), height: Math.max(0, Math.round(mount.clientHeight)) }; },
    setStatus(status) { pushed = status; render(built.live()); },
    setCatalogue(list) {
      catalogue = Array.isArray(list) ? list.slice(0, 64) : [];
      const keep = select.value;
      select.replaceChildren(h('option', { value: '', text: 'Choose…' }), ...catalogue.map(p => h('option', { value: p.id, text: `${p.name}${p.vendor ? ` (${p.vendor})` : ''}`.slice(0, 60) })));
      if (catalogue.some(p => p.id === keep)) select.value = keep;
      select.disabled = catalogue.length === 0;
      select.title = catalogue.length === 0 ? 'No bundled plugins are available in this build' : '';
    }
  };

  /** The status to show: the controller's, else `live.status[id]`, else one derived from telemetry. */
  function statusNow(live) {
    const fromLive = live?.status && Object.hasOwn(live.status, device.id) && live.status[device.id] && typeof live.status[device.id].state === 'string' ? live.status[device.id] : null;
    if (fromLive) return fromLive;
    if (pushed) return pushed;
    return statusFromTelemetry(cfg.badge, readLive(live, device.id, cfg.kind).t);
  }

  function render(live) {
    const status = statusNow(live);
    const t = readLive(live, device.id, cfg.kind).t;
    const vm = viewModel(status, current, { format: cfg.badge, presetName: t?.presetName });
    const encs = encoderDefs(vm.can.params ? status?.params : []);
    const sig = JSON.stringify([vm, encs.map(e => [e.id, e.value]), catalogue.length]);
    if (sig === lastSignature) return;
    lastSignature = sig;
    setProp(root.dataset, 'mode', vm.mode);
    setText(title, vm.title);
    setText(sub, vm.sub); setProp(sub, 'hidden', !vm.sub);
    setText(body, vm.body);
    setText(meta, vm.meta); setProp(meta, 'hidden', !vm.meta);
    setProp(acts, 'hidden', !(vm.mode === 'failed' || vm.mode === 'unsupported'));
    setProp(retryBtn, 'hidden', !vm.can.retry);
    setProp(banner, 'hidden', !vm.banner);
    setText(bannerText, vm.banner);
    setProp(resume, 'hidden', vm.bannerAction !== 'resume');
    if (!vm.editorVisible) { setProp(msg, 'hidden', false); if (!mount.firstChild) setProp(mount, 'hidden', true); }
    for (const [key, node] of Object.entries(lampNodes)) {
      const lamp = vm.lamps[key];
      setProp(node.l.el.dataset, 'color', lamp.color);
      node.l.set(lamp.lit);
      setText(node.text, lamp.text);
    }
    setAttr(stateBox, 'aria-label', `Host status: ${vm.lamps.plugin.text}, ${vm.lamps.engine.text}, ${vm.lamps.bypass.text}`);
    openKey.setDisabled(!vm.can.open, 'There is no closed editor to open');
    closeKey.setDisabled(!vm.can.close, 'The editor is not open');
    unloadKey.setDisabled(!vm.can.unload, 'No plugin is loaded');
    storeKey.setDisabled(!vm.can.save, 'Close the editor and load a plugin to store its state');
    loadKey.setDisabled(!vm.can.load, 'A plugin is loading');
    goKey.setDisabled(!vm.can.load, 'A plugin is loading');
    fileKey.setDisabled(!vm.can.load, 'A plugin is loading');
    display.set(vm.lcd.join('\n'));
    const wantSig = encoderSignature(encs);
    if (wantSig !== encoders.signature) { buildEncoders(encs); encoders.signature = wantSig; }
    for (const enc of encoders) {
      const d = encs.find(x => x.id === enc.id);
      if (d && enc.knob.control.dataset.active !== '1') enc.knob.set(d.value, { silent: true });
    }
    setProp(screenApi.root.dataset, 'state', vm.mode);
  }

  const baseDestroy = el.dwb.destroy;
  el.dwb.destroy = () => {
    try { fire('plugin-detach', { view }); } catch { /* the app may already be gone */ }
    baseDestroy();
    for (const e of encoders) e.knob.destroy?.();
    display.destroy?.();
  };
  el.dwb.hostView = view;
  render(ctx.live);
  // announce the front once it exists; the controller answers with setStatus / setCatalogue
  fire('plugin-attach', { view });
  return el;
}

