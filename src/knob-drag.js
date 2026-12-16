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
