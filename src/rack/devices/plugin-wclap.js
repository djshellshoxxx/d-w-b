// HX-C front: the WebCLAP plugin host (5U). A thin wrapper over the shared plugin-host shell
// (plugin-host-front.js) that sets the WebCLAP look: blue-slate chassis, orange format badge, `.wasm` / `.wclap`
// file loading. The unit shows the live plugin editor in its screen; see docs/PLUGIN_CRT_SPEC.md. MIT licence.
import { buildHostFront, HOST_ACTIONS } from './plugin-host-front.js';

export const KIND = 'plugin-wclap';
/** Actions this front can emit (handled by PluginController). */
export const ACTIONS = HOST_ACTIONS;

/** Look and wording of this host. */
export const CONFIG = Object.freeze({
  kind: KIND, adapter: 'wclap', model: 'HX-C', badge: 'WebCLAP', finish: 'clapBlue', tint: 'cyan', accent: '#ff8a3d', legend: '#e8edf3',
  fileAccept: '.wasm,.wclap,.gz,.tar.gz,application/wasm', fileLabel: 'Load file…'
});

/**
 * Build the HX-C front.
 * @param {object} ctx front context from RackView
 * @returns {HTMLElement}
 */
export function front(ctx) { return buildHostFront(ctx, CONFIG); }
