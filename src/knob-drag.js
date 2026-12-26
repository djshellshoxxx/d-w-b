// Knob drag for tool pages: lets a decorative rotary knob be driven by the real <input type="range"> laid over it.
// The input stays the control (role=slider, aria, arrow keys, Home/End, PageUp/PageDown, form events). This module only
// adds the hardware gesture on top: vertical drag (200 px = full range, 160 px on touch, Shift = x0.1) and double-click
// reset. It writes the value, then dispatches ordinary bubbling `input` events while dragging and one `change` event on
// release, so existing listeners (and their undo/commit logic) behave exactly as for a native slider. MIT licence.

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

/**
 * Snap a raw value to the input's step grid inside [min, max].
 * @param {HTMLInputElement} input
 * @param {number} raw
 * @returns {number}
 */
export function snapToInput(input, raw) {
  const min = Number(input.min);
  const max = Number(input.max);
  const step = Number(input.step) > 0 ? Number(input.step) : (max - min) / 100;
  return Number(clamp(min + Math.round((raw - min) / step) * step, min, max).toFixed(6));
}

/**
 * Normalised knob position 0..1 of a range input.
 * @param {HTMLInputElement} input
 * @returns {number}
 */
export function inputNorm(input) {
  const min = Number(input.min);
  const max = Number(input.max);
  return max > min ? clamp((Number(input.value) - min) / (max - min), 0, 1) : 0;
}

/**
 * Build the decorative (aria-hidden) knob graphic: LED arc, skirt, cap and pointer. The real range input is placed over it.
 * @returns {HTMLSpanElement}
 */
export function createKnob() {
  const knob = document.createElement('span');
  knob.className = 'knob';
  knob.setAttribute('aria-hidden', 'true');
  for (const part of ['ring', 'skirt', 'cap', 'ptr']) knob.append(Object.assign(document.createElement('i'), { className: `knob-${part}` }));
  return knob;
}

/**
 * Point a decorative knob at the value of its range input (sets --knob-angle/-pos/-lo/-hi). Bipolar inputs
 * (min < 0 < max, e.g. pan) light the arc outward from the centre detent.
 * @param {HTMLElement} knob
 * @param {HTMLInputElement} input
 */
export function syncKnob(knob, input) {
  const pos = inputNorm(input);
  const bipolar = Number(input.min) < 0 && Number(input.max) > 0;
  const from = bipolar ? Math.min(pos, 0.5) : 0;
  const to = bipolar ? Math.max(pos, 0.5) : pos;
  knob.style.setProperty('--knob-angle', `${-135 + pos * 270}deg`);
  knob.style.setProperty('--knob-pos', String(pos));
  knob.style.setProperty('--knob-lo', `${from * 270}deg`);
  knob.style.setProperty('--knob-hi', `${to * 270}deg`);
}

/**
 * Wrap a range input in a knob dial: decorative knob graphic (and optional L / R end legends) with the real input laid
 * over it. The input is moved into the dial; the graphic follows its value on `input` and `change`.
 * @param {HTMLInputElement} input
 * @param {{ends?: boolean}} [options] ends: add aria-hidden "L" and "R" legends (pan)
 * @returns {{dial: HTMLSpanElement, sync: () => void}}
 */
export function createDial(input, { ends = false } = {}) {
  const dial = document.createElement('span');
  dial.className = 'knob-wrap';
  const knob = createKnob();
  dial.append(knob);
  if (ends) {
    const legend = document.createElement('span');
    legend.className = 'pan-ends';
    legend.setAttribute('aria-hidden', 'true');
    legend.append(Object.assign(document.createElement('i'), { textContent: 'L' }), Object.assign(document.createElement('i'), { textContent: 'R' }));
    dial.append(legend);
  }
  dial.append(input);
  const sync = () => syncKnob(knob, input);
  sync();
  input.addEventListener('input', sync);
  input.addEventListener('change', sync);
  return { dial, sync };
}

/**
 * Delegate knob gestures for every `selector` input below `root` (works across re-renders of the children).
 * @param {HTMLElement} root stable container
 * @param {string} selector CSS selector of the overlay range inputs
 * @param {{resetValue?: (input: HTMLInputElement) => number | undefined}} [options]
 *   resetValue: value restored by a double-click (omit to disable the gesture)
 * @returns {() => void} removes the listeners
 */
export function bindKnobDrag(root, selector, options = {}) {
  let drag = null;
  const write = (input, value, notify) => {
    if (Number(input.value) === value) return false;
    input.value = String(value);
    if (notify) input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  };
  const onDown = event => {
    const input = event.target instanceof Element ? event.target.closest(selector) : null;
    if (!input || !root.contains(input) || input.disabled || event.button !== 0 || !event.isPrimary) return;
    // Drive the value ourselves: no native horizontal thumb drag, no text selection, no scroll start.
    event.preventDefault();
    input.focus({ preventScroll: true });
    drag = { input, id: event.pointerId, y: event.clientY, norm: inputNorm(input), start: Number(input.value), touch: event.pointerType === 'touch' };
    try { input.setPointerCapture(event.pointerId); } catch { /* A synthetic pointer cannot be captured; moves still arrive. */ }
  };
  const onMove = event => {
    if (!drag || event.pointerId !== drag.id) return;
    const span = drag.touch ? 160 : 200;
    const norm = clamp(drag.norm + (drag.y - event.clientY) / span * (event.shiftKey ? 0.1 : 1), 0, 1);
    const min = Number(drag.input.min);
    write(drag.input, snapToInput(drag.input, min + norm * (Number(drag.input.max) - min)), true);
  };
  const onUp = event => {
    if (!drag || event.pointerId !== drag.id) return;
    const { input, start } = drag;
    drag = null;
    try { input.releasePointerCapture(event.pointerId); } catch { /* Already released. */ }
    if (event.type === 'pointerup' && Number(input.value) !== start) input.dispatchEvent(new Event('change', { bubbles: true }));
    else if (event.type === 'pointercancel') write(input, start, true); // gesture aborted: restore the value, no commit
  };
  const onDouble = event => {
    const input = event.target instanceof Element ? event.target.closest(selector) : null;
    if (!input || !root.contains(input) || input.disabled || typeof options.resetValue !== 'function') return;
    const value = options.resetValue(input);
    if (!Number.isFinite(value)) return;
    const before = Number(input.value);
    if (write(input, snapToInput(input, value), true) && Number(input.value) !== before) input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  root.addEventListener('pointerdown', onDown);
  root.addEventListener('pointermove', onMove);
  root.addEventListener('pointerup', onUp);
  root.addEventListener('pointercancel', onUp);
  root.addEventListener('dblclick', onDouble);
  return () => {
    root.removeEventListener('pointerdown', onDown);
    root.removeEventListener('pointermove', onMove);
    root.removeEventListener('pointerup', onUp);
    root.removeEventListener('pointercancel', onUp);
    root.removeEventListener('dblclick', onDouble);
  };
}
