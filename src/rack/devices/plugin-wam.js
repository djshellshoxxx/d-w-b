// HX-W front: the Web Audio Modules 2 plugin host (5U). A thin wrapper over the shared plugin-host shell
// (plugin-host-front.js) that sets the WAM look: green-slate chassis, cyan format badge, module URL loading.
// The unit shows the live plugin editor in its screen; see docs/PLUGIN_CRT_SPEC.md. MIT licence.
import { buildHostFront, HOST_ACTIONS } from './plugin-host-front.js';

export const KIND = 'plugin-wam';
/** Actions this front can emit (handled by PluginController). */
export const ACTIONS = HOST_ACTIONS;

/** Look and wording of this host. */
export const CONFIG = Object.freeze({
  kind: KIND, adapter: 'wam', model: 'HX-W', badge: 'WAM 2', finish: 'wamGreen', tint: 'green', accent: '#5bd0e6', legend: '#e6f1ec',
  fileAccept: '.js,.mjs,application/javascript', fileLabel: 'Load file…'
});

/**
 * Build the HX-W front.
 * @param {object} ctx front context from RackView
 * @returns {HTMLElement}
 */
export function front(ctx) { return buildHostFront(ctx, CONFIG); }
