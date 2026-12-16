// Rack device fronts: dispatch `renderFront(device, ctx)` by `device.kind` to the kind module. Kinds owned by
// this workstream are imported statically; the effect / tool / plugin kinds are loaded lazily by dynamic
// import (a missing or broken file falls back to the generic front and never breaks the app). While a lazy
// module loads, the generic panel is shown and its face is swapped in place when the real front arrives.
// A kind module exports `KIND`, `ACTIONS` (action names it can emit) and `front(ctx)`. MIT licence.
import * as power from './power.js';
import * as bridge from './bridge.js';
import * as sequencer from './sequencer.js';
import * as synth from './synth.js';
import * as drums from './drums.js';
import * as mixer from './mixer.js';
import * as monitor from './monitor.js';
import * as recorder from './recorder.js';
import * as generic from './generic.js';
import { OPEN_ACTION, swapFace, ensureDeviceStyles } from './draw/parts.js';
import { getKind } from '../core/device-kinds.js';

export { TELEMETRY, sanitizeLive, sanitizeMeter, telemetryFields } from './live-contract.js';

/**
 * Loaded kind modules by device kind (null-prototype object). Statically known kinds are present at import;
 * lazy kinds appear after {@link loadKind} / {@link preloadFronts} resolves.
 * @type {Record<string, {KIND:string, ACTIONS:readonly string[], front:(ctx:object)=>HTMLElement}>}
 */
export const KINDS = Object.assign(Object.create(null), { power, bridge, sequencer, synth, drums, mixer, monitor, recorder });

const lazyLoaders = Object.freeze({
  'contour-eq': () => import('./contour-eq.js'),
  'press-compressor': () => import('./press-compressor.js'),
  'drift-delay': () => import('./drift-delay.js'),
  'audio-editor': () => import('./audio-editor.js'),
  arranger: () => import('./arranger.js'),
  export: () => import('./export.js'),
  patchbay: () => import('./patchbay.js'),
  'plugin-wclap': () => import('./plugin-wclap.js'),
  'plugin-wam': () => import('./plugin-wam.js')
});

/** Kinds that load lazily. */
export const LAZY_KINDS = Object.freeze(Object.keys(lazyLoaders));

const attempts = new Map();

/**
 * Load a lazy kind module. Resolves to the module or null (missing file, syntax error, wrong shape).
 * Each kind is attempted once per page load.
 * @param {string} kind
 * @returns {Promise<object|null>}
 */
export function loadKind(kind) {
  if (KINDS[kind]) return Promise.resolve(KINDS[kind]);
  const loader = Object.hasOwn(lazyLoaders, kind) ? lazyLoaders[kind] : null;
  if (!loader) return Promise.resolve(null);
  if (!attempts.has(kind)) {
    attempts.set(kind, loader().then(mod => {
      if (typeof mod?.front !== 'function') return null;
      KINDS[kind] = mod;
      return mod;
    }).catch(() => null));
  }
  return attempts.get(kind);
}

/**
 * Load every lazy kind (or the listed ones); await before the first render to avoid generic-then-swap.
 * @param {string[]} [kinds]
 * @returns {Promise<Record<string, object|null>>} kind -> module or null
 */
export async function preloadFronts(kinds = LAZY_KINDS) {
  const out = {};
  await Promise.all(kinds.map(async k => { out[k] = await loadKind(k); }));
  return out;
}

/**
 * Every action name the loaded fronts can emit (sorted, unique), always including `open`.
 * @returns {string[]}
 */
export function allActions() {
  const set = new Set([OPEN_ACTION]);
  for (const mod of Object.values(KINDS)) for (const a of mod.ACTIONS ?? []) set.add(a);
  return [...set].sort();
}

const guarded = (mod, ctx, label) => {
  try {
    const el = mod.front(ctx);
    if (el && el.classList?.contains('dwb-panel')) return el;
    console.warn(`dwb devices: ${label} front did not return a panel`);
  } catch (error) { console.error(`dwb devices: ${label} front failed`, error); }
  return null;
};

/**
 * Route panel actions through `ctx.action` when the app supplied it: every button `action` and screen
 * `open` reaches the app as `ctx.action(name, {value?, ...payload})` exactly once (the chassis `onAction`
 * path is bypassed for that unit so nothing is handled twice).
 * Push keys fire value 1 on press and 0 on release; the release is dropped unless the action is a hold
 * action of the kind (`HOLD_ACTIONS`, e.g. `sequence`, `audition`) or the key is a toggle (0 = off).
 * @param {HTMLElement} el
 * @param {object} ctx
 * @param {{HOLD_ACTIONS?:readonly string[]}|null} [mod] the kind module that built `el`
 */
function routeActions(el, ctx, mod) {
  if (typeof ctx.action !== 'function' || el.dataset.routed === '1') return;
  el.dataset.routed = '1';
  const hold = new Set(mod?.HOLD_ACTIONS ?? []);
  el.addEventListener('input', e => {
    const d = e.detail;
    if (!d || typeof d.action !== 'string' || d.action.startsWith('chassis:')) return;
    e.stopImmediatePropagation();
    e.stopPropagation();
    const toggle = e.target?.closest?.('.dwb-btn')?.hasAttribute('aria-pressed') === true;
    if (d.value === 0 && !toggle && !hold.has(d.action)) return;
    ctx.action(d.action, { ...(d.payload ?? {}), value: d.value });
  });
}

/**
 * Build the front panel for a device. Never throws and never returns null: an unknown kind, a missing or
 * failing kind module yields the generic front built from the descriptor.
 * @param {{id:string,kind:string,name?:string,params?:object}} device rack device state
 * @param {{descriptor?:object,state?:object,dispatch?:Function,setParam?:Function,compact?:boolean,live?:object,action?:(name:string,payload?:object)=>void}} [ctx]
 *   chassis context; `action(name, payload)` receives device actions (button keys and screen `open`)
 * @returns {HTMLElement} a `.dwb-panel`
 */
export function renderFront(device, ctx = {}) {
  ensureDeviceStyles();
  const descriptor = ctx.descriptor ?? getKind(device?.kind) ?? { kind: device?.kind ?? 'unknown', name: device?.name ?? 'Unit', model: '', units: 1, role: 'utility', ports: [], params: {} };
  const c = { ...ctx, device, descriptor };
  const mod = KINDS[device?.kind];
  let el = mod ? guarded(mod, c, descriptor.kind) : null;
  if (!el) {
    el = guarded(generic, c, 'generic');
    if (!el) throw new Error(`generic front failed for ${device?.kind}`);
    if (!mod && Object.hasOwn(lazyLoaders, device?.kind)) {
      const placeholder = el;
      loadKind(device.kind).then(loaded => {
        if (!loaded) return;
        const real = guarded(loaded, c, descriptor.kind);
        if (!real) return;
        swapFace(placeholder, real);
        routeActions(placeholder, c, loaded);
        placeholder.dwbUpdate?.(device, c.live);
      });
    }
  }
  routeActions(el, c, mod);
  return el;
}
