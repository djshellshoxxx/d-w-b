// Write-if-changed DOM helpers. The rack is polled ten times a second, and an attribute, text node or property that is
// set to the value it already has still invalidates style and paint. These compare with the node itself, so they stay
// right when something else wrote it in between. MIT licence.

/**
 * Text of a leaf element.
 * @param {Node} node
 * @param {any} value null and undefined read as empty
 */
export function setText(node, value) {
  const text = String(value ?? '');
  if (node.textContent !== text) node.textContent = text;
}

/**
 * Attribute; null and undefined remove it.
 * @param {Element} node
 * @param {string} name
 * @param {any} value
 */
export function setAttr(node, name, value) {
  const now = node.getAttribute(name);
  if (value === null || value === undefined) { if (now !== null) node.removeAttribute(name); } else if (now !== String(value)) node.setAttribute(name, String(value));
}

/**
 * Property of an object that writes through to the DOM: `hidden`, `disabled`, `title`, `value`, a `dataset` or `style` entry.
 * @param {object} target element, `element.dataset` or `element.style`
 * @param {string} name
 * @param {any} value
 */
export function setProp(target, name, value) { if (target[name] !== value) target[name] = value; }

/**
 * Inline style property (custom properties too); null and undefined remove it.
 * @param {HTMLElement|SVGElement} node
 * @param {string} name
 * @param {any} value
 */
export function setStyle(node, name, value) {
  const text = value === null || value === undefined ? '' : String(value);
  if (node.style.getPropertyValue(name) !== text) { if (text) node.style.setProperty(name, text); else node.style.removeProperty(name); }
}

/**
 * Deep equality of plain readings (numbers, strings, booleans, arrays, plain objects), as built fresh for every poll.
 * @param {any} a
 * @param {any} b
 * @returns {boolean}
 */
export function sameReading(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameReading(a[key], b[key]));
}
