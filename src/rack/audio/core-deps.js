// Resolves the optional rack-core helpers the runtime can use (descriptor lookup,
// authoritative validateRack/topoOrder/cablesInto/cablesFrom). Everything is
// optional: a missing or broken core module silently falls back to the local
// minimal versions in graph-utils.js, so the audio layer stays portable. MIT.
import { cablesFrom, cablesInto, topoOrder } from './graph-utils.js';

/** Dependencies with no rack-core: local queries, no descriptors, no validateRack. */
export const FALLBACK_DEPS = Object.freeze({
  validateRack: null,
  topoOrder,
  cablesInto,
  cablesFrom,
  getKind: () => null,
  authoritative: false,
});

async function tryImport(loader) {
  try { return await loader(); } catch { return {}; }
}

/**
 * Load whatever rack-core exports exist. Never throws.
 * @param {{kinds?:()=>Promise<object>, graph?:()=>Promise<object>, state?:()=>Promise<object>}} [loaders]
 *   override the importers (tests)
 * @returns {Promise<object>} deps in the shape the runtime expects
 */
export async function loadCoreDeps(loaders = {}) {
  const kinds = await tryImport(loaders.kinds ?? (() => import('../core/device-kinds.js')));
  const graph = await tryImport(loaders.graph ?? (() => import('../core/patch-graph.js')));
  const state = await tryImport(loaders.state ?? (() => import('../core/rack-state.js')));
  const fn = (module, name) => (typeof module[name] === 'function' ? module[name] : null);
  const topo = fn(graph, 'topoOrder');
  return Object.freeze({
    validateRack: fn(state, 'validateRack'),
    topoOrder: topo ?? topoOrder,
    cablesInto: fn(graph, 'cablesInto') ?? cablesInto,
    cablesFrom: fn(graph, 'cablesFrom') ?? cablesFrom,
    getKind: fn(kinds, 'getKind') ?? FALLBACK_DEPS.getKind,
    authoritative: Boolean(fn(state, 'validateRack') && topo),
  });
}
