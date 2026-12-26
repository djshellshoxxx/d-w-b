// Embed support for tool pages opened as rack close-ups (`?embed=1`, usually inside a same-origin iframe).
// Adds `html.dwb-embed` (chrome-less layout, see embed.css), announces `ready` to the parent window, relays
// close/navigate requests, and keeps links from navigating the frame away. Same-origin messaging only.
// Pure helpers are exported for unit tests and for the parent-side overlay (closeup.js). MIT licence.
//
// Wire protocol (all messages are plain objects; origin = the page's own origin, never "*"):
//   child  -> parent  { source:'dwb-embed', type:'ready',    tool, title }   page is loaded and chrome-less
//   child  -> parent  { source:'dwb-embed', type:'close',    tool }          user asked to close (Esc, requestClose())
//   child  -> parent  { source:'dwb-embed', type:'navigate', tool, href }    a same-origin link wants to leave the page
//   parent -> child   { source:'dwb-host',  type:'hello' }                   re-announce `ready` (late listener)
//   parent -> child   { source:'dwb-host',  type:'focus' }                   move focus into the page's main region
// Before a close-up goes away the parent also dispatches a CustomEvent on this page's own window (same origin only):
//   dwb-flush  detail = { waitUntil(promise) }
// A page that saves by itself writes pending work now and passes the promise. A page with autosave off or a running
// recording does nothing: its beforeunload guard stays armed and the parent asks the user.
// The receiver must check `isTrustedMessage(event, { origin, source })` first, then `parseEmbedMessage` /
// `parseHostMessage`, and may re-validate a navigate target with `safeNavigateTarget`.

/** Query parameter that switches a tool page into close-up mode (`?embed=1`). */
export const EMBED_PARAM = 'embed';
/** Class set on `<html>` in close-up mode; every rule in embed.css is scoped to it. */
export const EMBED_CLASS = 'dwb-embed';
/** `source` field of messages sent by an embedded page. */
export const EMBED_SOURCE = 'dwb-embed';
/** `source` field of messages sent by the host (parent) page. */
export const HOST_SOURCE = 'dwb-host';
/** Message types an embedded page may send. */
export const EMBED_MESSAGE_TYPES = Object.freeze(['ready', 'close', 'navigate']);
/** Message types a host page may send to an embedded page. */
export const HOST_MESSAGE_TYPES = Object.freeze(['hello', 'focus']);
/** Event the host dispatches on an embedded page's window before closing it (see the protocol above). */
export const FLUSH_EVENT = 'dwb-flush';
/**
 * Exact one-line classic script placed inline in each tool page's head so the class exists before first paint
 * (no flash of page chrome). A test keeps every page's copy identical to this constant and equivalent to
 * {@link isEmbedded}.
 */
export const EMBED_BOOT_SNIPPET = "try{if(new URLSearchParams(location.search).get('embed')==='1')document.documentElement.classList.add('dwb-embed')}catch(e){}";

const MAX_TEXT = 80;
const MAX_HREF = 2048;
const TOOL_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TEXT_BAD = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number', 'date', 'datetime-local', 'month', 'time', 'week']);
const OWN_ESCAPE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'dialog', 'alertdialog', 'tree', 'treegrid']);
const HANDLES = new WeakMap();

// ---------------------------------------------------------------- pure helpers

/**
 * True when the query string asks for close-up mode: `embed=1` exactly (the first `embed` parameter).
 * @param {string} [search] a `location.search` string (default: the current page's)
 * @returns {boolean}
 */
export function isEmbedded(search = globalThis.location?.search ?? '') {
  if (typeof search !== 'string') return false;
  try { return new URLSearchParams(search).get(EMBED_PARAM) === '1'; } catch { return false; }
}

/**
 * True when `win` is displayed inside another window (iframe), including a cross-origin one.
 * @param {{parent?:unknown}} win
 * @returns {boolean}
 */
export function isFramed(win) {
  try { return Boolean(win) && win.parent !== undefined && win.parent !== null && win.parent !== win; } catch { return false; }
}

/**
 * Strip control and bidi-override characters, trim and bound a display string.
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string} '' for non-strings
 */
export function cleanText(value, max = MAX_TEXT) {
  return typeof value === 'string' ? value.replace(TEXT_BAD, '').trim().slice(0, max).trim() : '';
}

/**
 * Normalise a tool id (`[a-z0-9-]{1,32}`, e.g. 'piano-roll'); anything else becomes 'unknown'.
 * @param {unknown} value
 * @returns {string}
 */
export function cleanTool(value) {
  return typeof value === 'string' && TOOL_ID.test(value) ? value : 'unknown';
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function dataFields(value, allowed) {
  if (!plain(value)) return null;
  const out = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
    out[key] = descriptor.value;
  }
  return out;
}

/**
 * Build an embedded-page message. Strings are cleaned and bounded.
 * @param {'ready'|'close'|'navigate'} type
 * @param {{tool?:string, title?:string, href?:string}} [fields]
 * @returns {Readonly<object>}
 * @throws {TypeError} unknown type, or a navigate message without a usable href
 */
export function makeEmbedMessage(type, { tool, title, href } = {}) {
  if (!EMBED_MESSAGE_TYPES.includes(type)) throw new TypeError('Unknown embed message type.');
  const message = { source: EMBED_SOURCE, type, tool: cleanTool(tool) };
  if (type === 'ready') message.title = cleanText(title);
  if (type === 'navigate') {
    if (typeof href !== 'string' || !href || href.length > MAX_HREF) throw new TypeError('A navigate message needs a link of at most 2048 characters.');
    message.href = href;
  }
  return Object.freeze(message);
}

/**
 * Validate a message received from an embedded page (host side). Strict: exact source, known type, only the
 * fields of that type, bounded strings, data properties only. Never throws.
 * @param {unknown} data `event.data`
 * @returns {Readonly<{type:string, tool:string, title?:string, href?:string}>|null} null when invalid
 */
export function parseEmbedMessage(data) {
  const fields = dataFields(data, ['source', 'type', 'tool', 'title', 'href']);
  if (!fields || fields.source !== EMBED_SOURCE || !EMBED_MESSAGE_TYPES.includes(fields.type)) return null;
  if (typeof fields.tool !== 'string' || !TOOL_ID.test(fields.tool)) return null;
  const expected = { ready: ['source', 'type', 'tool', 'title'], close: ['source', 'type', 'tool'], navigate: ['source', 'type', 'tool', 'href'] }[fields.type];
  if (Object.keys(fields).length !== expected.length || !expected.every(key => Object.hasOwn(fields, key))) return null;
  const out = { type: fields.type, tool: fields.tool };
  if (fields.type === 'ready') {
    if (typeof fields.title !== 'string' || fields.title.length > MAX_TEXT || cleanText(fields.title) !== fields.title) return null;
    out.title = fields.title;
  }
  if (fields.type === 'navigate') {
    if (typeof fields.href !== 'string' || !fields.href || fields.href.length > MAX_HREF) return null;
    out.href = fields.href;
  }
  return Object.freeze(out);
}

/**
 * Validate a message received from the host page (embedded side). Never throws.
 * @param {unknown} data `event.data`
 * @returns {Readonly<{type:'hello'|'focus'}>|null}
 */
export function parseHostMessage(data) {
  const fields = dataFields(data, ['source', 'type']);
  if (!fields || Object.keys(fields).length !== 2 || fields.source !== HOST_SOURCE || !HOST_MESSAGE_TYPES.includes(fields.type)) return null;
  return Object.freeze({ type: fields.type });
}

/**
 * Same-origin check for `message` events: the event must come from exactly the pinned window and the page's
 * own (non-opaque) origin. A missing or opaque expectation never matches.
 * @param {{origin?:string, source?:unknown}} event
 * @param {{origin:string, source:unknown}} expected
 * @returns {boolean}
 */
export function isTrustedMessage(event, expected) {
  try {
    if (!event || typeof event !== 'object' || !expected) return false;
    const { origin, source } = expected;
    if (typeof origin !== 'string' || origin === '' || origin === 'null') return false;
    if (source === undefined || source === null) return false;
    return event.origin === origin && event.source === source;
  } catch { return false; }
}

/**
 * Host-side guard for a navigate request: only same-origin http(s) links without credentials qualify.
 * @param {unknown} href
 * @param {string} origin the host page's origin
 * @param {string} [base] base URL for relative links (default: origin)
 * @returns {string|null} absolute URL, or null when it must be ignored
 */
export function safeNavigateTarget(href, origin, base = origin) {
  if (typeof href !== 'string' || !href || href.length > MAX_HREF || typeof origin !== 'string' || origin === 'null') return null;
  try {
    const url = new URL(href, base);
    if (url.origin !== origin || !/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

/**
 * Decide what to do with a clicked link inside an embedded page.
 * `allow` = let the browser act (downloads, fragments, blob previews, links that open another window);
 * `parent` = ask the parent to open it (same-origin navigation); `external` = open in a new tab with
 * noopener (cross-origin navigation); `suppress` = do nothing (javascript:, data:, file:, unparsable ...).
 * @param {{href:string, pageHref:string, origin:string, download?:boolean, target?:string|null}} link
 * @returns {'allow'|'parent'|'external'|'suppress'}
 */
export function classifyLink({ href, pageHref, origin, download = false, target = '' }) {
  let url;
  let page;
  try { url = new URL(href); page = new URL(pageHref); } catch { return 'suppress'; }
  if (download) return 'allow';
  if (url.protocol === 'blob:') return 'allow';
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'suppress';
  if (url.href.split('#')[0] === page.href.split('#')[0]) return 'allow';
  const frame = String(target ?? '').trim().toLowerCase();
  if (frame !== '' && frame !== '_self' && frame !== '_top' && frame !== '_parent') return 'allow';
  return url.origin === origin && origin !== 'null' ? 'parent' : 'external';
}

/**
 * Should an Escape key press be relayed as a close request? Never when a control may use Escape itself
 * (text entry, selects, menus, dialogs, or `data-dwb-esc="own"`), when the page already handled the key
 * (`defaultPrevented`), during a pointer drag, with modifiers, auto-repeat or IME composition.
 * @param {{key:string, defaultPrevented?:boolean, repeat?:boolean, isComposing?:boolean, ctrlKey?:boolean,
 *   altKey?:boolean, metaKey?:boolean, shiftKey?:boolean, pointerActive?:boolean,
 *   target?:{tag?:string, type?:string, editable?:boolean, role?:string, inDialog?:boolean}}} info
 * @returns {boolean}
 */
export function shouldRelayEscape(info) {
  if (!info || info.key !== 'Escape' || info.defaultPrevented || info.repeat || info.isComposing) return false;
  if (info.ctrlKey || info.altKey || info.metaKey || info.shiftKey || info.pointerActive) return false;
  const target = info.target ?? {};
  if (target.editable || target.inDialog) return false;
  const tag = String(target.tag ?? '').toLowerCase();
  if (tag === 'textarea' || tag === 'select') return false;
  if (tag === 'input' && TEXT_INPUT_TYPES.has(String(target.type ?? 'text').toLowerCase())) return false;
  return !OWN_ESCAPE_ROLES.has(String(target.role ?? '').toLowerCase());
}

/**
 * Describe a DOM element for {@link shouldRelayEscape}.
 * @param {Element|null} element
 * @returns {{tag:string, type:string, editable:boolean, role:string, inDialog:boolean}}
 */
export function describeTarget(element) {
  const read = name => { try { return element?.getAttribute?.(name) ?? ''; } catch { return ''; } };
  let inDialog = false;
  try { inDialog = Boolean(element?.closest?.('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-dwb-esc="own"]')); } catch { /* treat as not in a dialog */ }
  return { tag: String(element?.tagName ?? ''), type: String(element?.type ?? read('type')), editable: element?.isContentEditable === true, role: read('role'), inDialog };
}

// ---------------------------------------------------------------- page wiring

function focusMain(doc) {
  const main = doc.querySelector?.('main, [role="main"], #tool-app');
  if (!main) return false;
  if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
  main.focus({ preventScroll: true });
  return true;
}

/**
 * Enable close-up mode on a tool page. Does nothing (and returns an inert handle) unless the URL has
 * `?embed=1`, so standalone pages behave exactly as before. In close-up mode: adds `html.dwb-embed`; when the
 * page is framed by a same-origin window it announces `ready`, answers the host's `hello`/`focus`, relays
 * Escape as `close`, and routes links that would navigate the frame away (see {@link classifyLink}).
 * Safe when `window === window.parent` (no messaging then) and on opaque origins (no messaging).
 * Calling it twice returns the first handle.
 * @param {{tool?:string, title?:string}} [page] tool id such as 'piano-roll' and its display title
 * @param {{window?:Window, document?:Document}} [env] test seam
 * @returns {{embedded:boolean, framed:boolean, requestClose:()=>boolean, dispose:()=>void}}
 */
export function initEmbed({ tool, title } = {}, env = {}) {
  const win = env.window ?? globalThis.window;
  const doc = env.document ?? win?.document;
  const inert = Object.freeze({ embedded: false, framed: false, requestClose: () => false, dispose: () => {} });
  if (!win || !doc || !isEmbedded(win.location?.search ?? '')) return inert;
  const existing = HANDLES.get(win);
  if (existing) return existing;
  doc.documentElement.classList.add(EMBED_CLASS);
  const framed = isFramed(win);
  const origin = String(win.location?.origin ?? 'null');
  const toolId = cleanTool(tool);
  const label = cleanText(title) || cleanText(String(doc.title ?? '').replace(/\s*[·|-]\s*dæwæb\s*$/iu, ''));
  const listeners = [];
  const listen = (target, type, handler, options) => { target.addEventListener(type, handler, options); listeners.push(() => target.removeEventListener(type, handler, options)); };
  const post = (type, fields) => {
    if (!framed || origin === 'null' || origin === '') return false;
    try { win.parent.postMessage(makeEmbedMessage(type, { tool: toolId, ...fields }), origin); return true; } catch { return false; }
  };
  let loaded = doc.readyState === 'complete';
  let pointerActive = false;
  const announce = () => post('ready', { title: label });
  const handle = {
    embedded: true,
    framed,
    requestClose: () => post('close', {}),
    dispose() { for (const remove of listeners.splice(0)) remove(); HANDLES.delete(win); }
  };
  HANDLES.set(win, handle);
  if (!framed || origin === 'null' || origin === '') return handle;

  if (loaded) announce();
  else listen(win, 'load', () => { loaded = true; announce(); }, { once: true });
  listen(win, 'message', event => {
    if (!isTrustedMessage(event, { origin, source: win.parent })) return;
    const message = parseHostMessage(event.data);
    if (message?.type === 'hello' && loaded) announce();
    if (message?.type === 'focus') focusMain(doc);
  });
  listen(win, 'pointerdown', () => { pointerActive = true; }, true);
  listen(win, 'pointerup', () => { pointerActive = false; }, true);
  listen(win, 'pointercancel', () => { pointerActive = false; }, true);
  listen(win, 'keydown', event => {
    const info = {
      key: event.key, defaultPrevented: event.defaultPrevented, repeat: event.repeat, isComposing: event.isComposing,
      ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey, shiftKey: event.shiftKey, pointerActive,
      target: describeTarget(event.target)
    };
    if (shouldRelayEscape(info)) handle.requestClose();
  });
  listen(doc, 'click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const anchor = event.target?.closest?.('a[href]');
    if (!anchor) return;
    const action = classifyLink({
      href: String(anchor.href), pageHref: String(win.location.href), origin, download: anchor.hasAttribute('download'), target: anchor.getAttribute('target')
    });
    if (action === 'allow') return;
    event.preventDefault();
    if (action === 'parent') { try { post('navigate', { href: String(anchor.href) }); } catch { /* an over-long link is simply ignored */ } }
    else if (action === 'external') win.open(String(anchor.href), '_blank', 'noopener,noreferrer');
  });
  return handle;
}
