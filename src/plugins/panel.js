// Automatic parameter panel: a descriptor any UI can turn into knobs, plus a plain-DOM renderer (sliders / selects) used when a plugin has no editor of
// its own or its editor fails. Format-agnostic: it only needs PluginInstance.params / getParam / setParam. MIT.
import { LIMITS } from './limits.js';


/**
 * Descriptor for a generic knob/slider panel (what a UI builds when a plugin has no editor of its own).
 * @param {Array<object>} params PluginInstance.params entries
 * @param {{title?: string, values?: Map<string, number>, choices?: Map<string, Array<{value: number, label: string}>>}} [options]
 */
export function buildParameterPanel(params, { title = 'Parameters', values = new Map(), choices = new Map() } = {}) {
  const controls = params.slice(0, LIMITS.maxParams).map(p => {
    const span = p.max - p.min;
    const control = {
      id: p.id, label: p.name, group: p.group || '', min: p.min, max: p.max, default: p.default, unit: p.unit || '',
      type: p.stepped ? (choices.has(p.id) ? 'choice' : 'stepped') : 'continuous', step: p.stepped ? 1 : span > 0 ? span / 1000 : 0, value: values.has(p.id) ? values.get(p.id) : p.default
    };
    if (choices.has(p.id)) control.choices = choices.get(p.id);
    return control;
  });
  return { kind: 'parameters', title, controls };
}

/** Plain-DOM parameter panel (sliders / selects). `instance` needs params, getParam, setParam. Returns { element, destroy, kind:'parameters' }. */
export function mountParameterPanel(container, instance, { document: doc = globalThis.document, panel } = {}) {
  const descriptor = panel ?? buildParameterPanel(instance.params);
  const root = doc.createElement('div');
  root.className = 'plugin-parameter-panel';
  root.setAttribute('role', 'group'); root.setAttribute('aria-label', descriptor.title);
  root.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:8px 12px;padding:8px;font:12px/1.3 system-ui,sans-serif';
  const outputs = [];
  for (const c of descriptor.controls) {
    const row = doc.createElement('label'); row.style.cssText = 'display:grid;gap:2px';
    const name = doc.createElement('span'); name.textContent = c.label + (c.unit && c.type === 'continuous' ? ` (${c.unit})` : '');
    let input;
    if (c.type === 'choice') {
      input = doc.createElement('select');
      for (const choice of c.choices) { const option = doc.createElement('option'); option.value = String(choice.value); option.textContent = choice.label; input.appendChild(option); }
      input.value = String(instance.getParam(c.id) ?? c.default);
      input.addEventListener('change', () => instance.setParam(c.id, Number(input.value)));
    } else {
      input = doc.createElement('input'); input.type = 'range';
      input.min = String(c.min); input.max = String(c.max); input.step = String(c.step || 'any'); input.value = String(instance.getParam(c.id) ?? c.default);
      const out = doc.createElement('output'); out.textContent = Number(input.value).toFixed(c.type === 'stepped' ? 0 : 2); outputs.push(out);
      input.addEventListener('input', () => { out.textContent = Number(input.value).toFixed(c.type === 'stepped' ? 0 : 2); instance.setParam(c.id, Number(input.value)); });
      row.append(name, input, out); root.appendChild(row); continue;
    }
    row.append(name, input); root.appendChild(row);
  }
  container.appendChild(root);
  return { kind: 'parameters', element: root, destroy() { root.remove(); } };
}
