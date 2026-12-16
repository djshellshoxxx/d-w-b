// Patchbay adapter: normalled points. Each [in, out] path in the descriptor is a
// straight wire, so a signal patched into `in-NN` appears on `out-NN`. Without a
// descriptor it wires in-01..in-24 to out-01..out-24. MIT.
import { createPortNode, dict, safeDisconnect } from '../util.js';

const DEFAULT_POINTS = 24;

/** @type {(context: BaseAudioContext, device: object, services?: object) => object} */
export function createPatchbayAdapter(context, device, services = {}) {
  const descriptor = services.descriptor ?? null;
  const paths = Array.isArray(descriptor?.paths) && descriptor.paths.length
    ? descriptor.paths
    : Array.from({ length: DEFAULT_POINTS }, (_, i) => { const n = String(i + 1).padStart(2, '0'); return [`in-${n}`, `out-${n}`]; });
  const inputs = dict();
  const outputs = dict();
  const nodes = [];
  const jack = (table, id) => {
    if (!table[id]) { table[id] = createPortNode(context, 1); nodes.push(table[id]); }
    return table[id];
  };
  const wires = [];
  for (const [from, to] of paths.slice(0, 256)) {
    if (typeof from !== 'string' || typeof to !== 'string') continue;
    const a = jack(inputs, from);
    const b = jack(outputs, to);
    a.connect(b);
    wires.push([a, b]);
  }
  let bypassed = false;
  return {
    inputs,
    outputs,
    params: dict(),
    portOrder: { in: Object.keys(inputs), out: Object.keys(outputs) },
    // A bypassed patchbay is a dead panel: wires are lifted.
    setBypassed(value) {
      const next = value === true;
      if (next === bypassed) return;
      bypassed = next;
      for (const [a, b] of wires) { if (next) safeDisconnect(a, b); else a.connect(b); }
    },
    dispose() { for (const node of nodes) safeDisconnect(node); },
  };
}
