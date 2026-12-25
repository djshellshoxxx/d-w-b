// Close-up overlay: opens a tool page (same origin) in one iframe with `?embed=1&session=...`, traps
// focus, returns focus to the opener on close, offers pop-out to a named window, shows loading/failed
// states and speaks the {source:'dwb-embed'} postMessage protocol with strict origin checks. Before a
// close-up goes away its page may save (`dwb-flush`), and unsaved work goes only when the user agrees. MIT licence.
import { icon, h } from './kit.js';
import { FLUSH_EVENT } from '../embed.js';

/** Message types an embedded tool may post to the rack. */
export const EMBED_MESSAGES = Object.freeze(['ready', 'close', 'title']);
const SESSION_RE = /^[A-Za-z0-9_.-]{1,80}$/;

/**
 * Build the iframe URL: same origin only, http(s) only, `embed=1` plus an optional validated `session`.
 * @param {string} url absolute or root-relative tool URL
 * @param {{origin:string, session?:string}} o
 * @returns {string} URL string to load
 * @throws {TypeError} for cross-origin, non-http(s) or malformed URLs
 */
export function buildEmbedUrl(url, { origin, session }) {
  if (typeof url !== 'string' || url.length > 2048) throw new TypeError('Close-up url must be a string.');
  let parsed;
  try { parsed = new URL(url, origin); } catch { throw new TypeError('Close-up url is not valid.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new TypeError('Close-up url must be http or https.');
  if (parsed.origin !== new URL(origin).origin) throw new TypeError('Close-up url must be same-origin.');
  parsed.searchParams.set('embed', '1');
  if (session !== undefined) {
    if (typeof session !== 'string' || !SESSION_RE.test(session)) throw new TypeError('Session id has invalid characters.');
    parsed.searchParams.set('session', session);
  }
  return parsed.pathname + parsed.search + parsed.hash;
}

/**
 * The page the pop-out window opens: the tool URL without `embed` (the tool runs standalone).
 * @param {string} url
 * @param {{origin:string, session?:string}} o
 * @returns {string}
 */
export function buildPopoutUrl(url, { origin, session }) {
  const parsed = new URL(buildEmbedUrl(url, { origin, session }), origin);
  parsed.searchParams.delete('embed');
  return parsed.pathname + parsed.search + parsed.hash;
}

/**
 * Validate an incoming message: origin equals ours, source is the live iframe window, shape is
 * `{source:'dwb-embed', type:'ready'|'close'|'title', title?}`.
 * @param {{origin:string, source:any, data:any}} event
 * @param {{origin:string, source:any}} expect
 * @returns {{type:string,title?:string}|null} null when not trusted
 */
export function parseEmbedMessage(event, { origin, source }) {
  if (!event || event.origin !== origin || !source || event.source !== source) return null;
  const data = event.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data) || data.source !== 'dwb-embed') return null;
  if (!EMBED_MESSAGES.includes(data.type)) return null;
  if (data.type === 'title') {
    if (typeof data.title !== 'string') return null;
    return { type: 'title', title: data.title.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80) };
  }
  return { type: data.type };
}

// How long WebKit lets a timer that was made in a click open a window.
const CLICK_LASTS_MS = 1000;
const FOCUSABLE = 'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Manager that owns at most one close-up iframe.
 */
export class CloseupManager {
  #opts; #overlay = null; #iframe = null; #state = null; #titleEl = null; #opener = null; #timer = 0;
  #current = null; #listener; #keyListener; #previousInert = null; #leaving = null; #saved = false; #destroyed = false;

  /**
   * @param {object} [o]
   * @param {HTMLElement} [o.root] where the overlay is mounted (default document.body)
   * @param {HTMLElement} [o.background] element made inert while open (the rack)
   * @param {string} [o.session] session id passed as `?session=`
   * @param {string} [o.origin] trusted origin (default location.origin)
   * @param {number} [o.timeoutMs] loading timeout before the failed state (default 15000)
   * @param {number} [o.flushMs] how long closing waits for the page to save pending work (default 2000)
   * @param {(title:string)=>void} [o.onBlocked] the close-up is closed, but the browser blocked its pop-out window
   * @param {Function} [o.windowOpen] window.open replacement (tests)
   */
  constructor(o = {}) {
    this.#opts = { root: o.root ?? document.body, background: o.background ?? null, session: o.session, origin: o.origin ?? location.origin, timeoutMs: o.timeoutMs ?? 15000, flushMs: o.flushMs ?? 2000, onBlocked: o.onBlocked ?? (() => {}), windowOpen: o.windowOpen ?? ((...a) => window.open(...a)) };
    this.#listener = e => this.#onMessage(e);
    this.#keyListener = e => this.#onKey(e);
    window.addEventListener('message', this.#listener);
  }

  /** True while the overlay is mounted. */
  get isOpen() { return this.#overlay !== null; }

  /** The single live iframe, or null. */
  get iframe() { return this.#iframe; }

  /**
   * Open a tool close-up (any previous one is closed first, so only one iframe is ever alive).
   * @param {{tool:string,url:string,title?:string}} spec
   * @returns {boolean|Promise<boolean>} true when open, false when the url was rejected. A promise when the current
   *   close-up has unsaved work: true once it was replaced, false when the user kept it (not an error).
   */
  open({ tool, url, title }) {
    if (this.#destroyed) return false;
    let src;
    try { src = buildEmbedUrl(url, { origin: this.#opts.origin, session: this.#opts.session }); } catch { return false; }
    const left = this.close({ restoreFocus: false });
    if (left !== true) return left.then(closed => closed && this.open({ tool, url, title }));
    // Still set when this replaces a close-up: focus goes back to whatever opened the first one.
    this.#opener ??= document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    this.#current = { tool: String(tool ?? 'tool').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'tool', url, title: String(title ?? tool ?? 'Close-up').slice(0, 80) };
    const titleId = `dwb-closeup-title-${Math.random().toString(36).slice(2, 8)}`;
    this.#titleEl = h('h2', { id: titleId, tabindex: '-1', text: this.#current.title });
    const pop = h('button', { type: 'button', 'aria-label': `Pop out ${this.#current.title} to its own window` }, icon('pop'), h('span', { text: 'Pop out' }));
    const close = h('button', { type: 'button', 'aria-label': `Close ${this.#current.title}` }, icon('close'), h('span', { text: 'Close' }));
    pop.addEventListener('click', () => this.popOut());
    close.addEventListener('click', () => this.close());
    this.#iframe = h('iframe', { title: this.#current.title, src, referrerpolicy: 'same-origin', allow: 'autoplay; microphone; clipboard-write', loading: 'eager' });
    this.#iframe.addEventListener('load', () => this.#onLoad());
    this.#state = h('div', { class: 'dwb-closeup__state', role: 'status' });
    const sentinelStart = h('span', { tabindex: '0', 'data-sentinel': 'start', 'aria-hidden': 'true' });
    const sentinelEnd = h('span', { tabindex: '0', 'data-sentinel': 'end', 'aria-hidden': 'true' });
    sentinelStart.addEventListener('focus', () => this.#focusEdge('last'));
    sentinelEnd.addEventListener('focus', () => this.#focusEdge('first'));
    this.#overlay = h('div', { class: 'dwb-closeup', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      sentinelStart, h('header', {}, this.#titleEl, pop, close), h('div', { class: 'dwb-closeup__frame' }, this.#iframe, this.#state), sentinelEnd);
    this.#setState('loading');
    this.#opts.root.append(this.#overlay);
    if (this.#opts.background) { this.#previousInert = this.#opts.background.inert; this.#opts.background.inert = true; }
    document.addEventListener('keydown', this.#keyListener, true);
    this.#timer = setTimeout(() => this.#setState('failed'), this.#opts.timeoutMs);
    close.focus();
    return true;
  }

  /**
   * Close the overlay, destroy the iframe and return focus to whatever opened it. With nothing unsaved in the page
   * this happens at once. Otherwise the page may first save what it saves by itself, and if work or a recording is
   * still unsaved the user decides; staying changes nothing.
   * @param {{restoreFocus?:boolean, force?:boolean}} [o] `force` skips the save and the question
   * @returns {true|Promise<boolean>} true when closed at once, otherwise a promise of whether it closed
   */
  close({ restoreFocus = true, force = false } = {}) {
    if (!this.#overlay) return true;
    if (!force) {
      if (this.#leaving) return this.#leaving;
      if (this.#hasUnsavedWork()) {
        let settle;
        // Set before asking, so a second close during the wait or the question joins this one.
        const left = this.#leaving = new Promise(resolve => { settle = resolve; });
        settle(this.#leave(restoreFocus).finally(() => { this.#leaving = null; }));
        return left;
      }
    }
    this.#teardown(restoreFocus);
    return true;
  }

  /**
   * Close the overlay and open the tool page standalone in a window. The window reads the saved work, so it opens after
   * the close: at once (inside the click) when nothing is pending, otherwise when the work is saved or given up.
   */
  popOut() {
    if (!this.#current || this.#leaving) return;
    const { title, tool } = this.#current;
    const target = buildPopoutUrl(this.#current.url, { origin: this.#opts.origin, session: this.#opts.session });
    const name = `dwb-${tool}`;
    const start = performance.now();
    const left = this.close();
    if (left === true) { this.#opts.windowOpen(target, name, 'noopener'); return; }
    let closed = false, waiting = true;
    const timers = [];
    const show = () => {
      if (!closed) return;
      closed = false;
      timers.forEach(clearTimeout);
      if (performance.now() - start < CLICK_LASTS_MS - 25) { this.#opts.windowOpen(target, name, 'noopener'); return; }
      // The click may be too long ago for the browser. Only without noopener does the answer tell, and then the name would
      // find the window of an earlier Pop out and load it again.
      const view = this.#opts.windowOpen(target, '_blank');
      if (view) view.opener = null;
      else this.#opts.onBlocked(title);
    };
    // The end of a save comes from the frame that is gone by then, and WebKit opens no window from there. With its pop-up
    // blocker on it then opens one only from a timer that was made in the click.
    for (let ms = 50; ms < CLICK_LASTS_MS; ms += 50) timers.push(setTimeout(show, ms));
    timers.push(setTimeout(() => { waiting = false; show(); }, CLICK_LASTS_MS));
    left.then(result => {
      closed = result;
      if (!this.#saved) show(); // only a question was asked, and that inside the click
      else if (!waiting) setTimeout(show);
    });
  }

  /** Remove listeners and any open overlay, without a question: the rack page itself is going away. */
  destroy() { this.#destroyed = true; this.close({ restoreFocus: false, force: true }); window.removeEventListener('message', this.#listener); }

  #teardown(restoreFocus) {
    clearTimeout(this.#timer);
    document.removeEventListener('keydown', this.#keyListener, true);
    this.#iframe.remove();
    this.#overlay.remove();
    this.#overlay = this.#iframe = this.#state = this.#titleEl = null;
    if (this.#opts.background) this.#opts.background.inert = this.#previousInert ?? false;
    const opener = this.#opener;
    if (restoreFocus) { this.#opener = null; if (opener?.isConnected) opener.focus({ preventScroll: true }); }
    this.#current = null;
  }

  // Ask the page itself, through the guard it already has for leaving. Removing a frame fires no such question.
  #hasUnsavedWork() {
    try { return !this.#iframe.contentWindow.dispatchEvent(new Event('beforeunload', { cancelable: true })); } catch { return false; /* never loaded, or not ours to ask */ }
  }

  async #leave(restoreFocus) {
    const frame = this.#iframe;
    const saves = [];
    this.#saved = false;
    try { frame.contentWindow.dispatchEvent(new CustomEvent(FLUSH_EVENT, { detail: { waitUntil: promise => { saves.push(promise); } } })); } catch { /* the question below still stands */ }
    if (saves.length) {
      this.#saved = true; // the rest runs outside the click that asked to leave
      this.#setState('saving');
      let timer;
      await Promise.race([Promise.allSettled(saves), new Promise(resolve => { timer = setTimeout(resolve, this.#opts.flushMs); })]);
      clearTimeout(timer);
    }
    const question = () => {
      const work = this.#current.tool === 'recorder' ? 'unsaved work or a running recording' : 'unsaved work';
      return `${this.#current.title} has ${work}. If you close it now, you may lose it.\n\nClose anyway?`;
    };
    const stay = this.#hasUnsavedWork() && !window.confirm(question());
    if (this.#iframe !== frame) return true; // already torn down by destroy()
    if (stay) {
      this.#setState('ready');
      return false;
    }
    this.#teardown(restoreFocus);
    return true;
  }

  #setState(kind) {
    if (!this.#state) return;
    this.#state.replaceChildren();
    this.#state.setAttribute('data-kind', kind);
    if (kind === 'ready') { this.#state.hidden = true; return; }
    this.#state.hidden = false;
    if (kind === 'loading') { this.#state.append(h('p', { text: `Loading ${this.#current.title}...` })); return; }
    if (kind === 'saving') { this.#state.append(h('p', { text: `Saving ${this.#current.title}...` })); return; }
    const retry = h('button', { type: 'button', text: 'Try again' });
    const pop = h('button', { type: 'button', text: 'Open in its own window' });
    // Not to a button: a held Enter repeats, and Close would be the next one pressed.
    retry.addEventListener('click', () => { this.#titleEl.focus(); this.#setState('loading'); clearTimeout(this.#timer); this.#timer = setTimeout(() => this.#setState('failed'), this.#opts.timeoutMs); this.#iframe.src = buildEmbedUrl(this.#current.url, { origin: this.#opts.origin, session: this.#opts.session }); });
    pop.addEventListener('click', () => this.popOut());
    this.#state.append(h('p', { text: `${this.#current.title} did not load.` }), h('div', { class: 'row', style: { display: 'flex', gap: '8px', justifyContent: 'center' } }, retry, pop));
    // The focus stays where it is: a press on Close may be on its way.
  }

  #onLoad() {
    if (!this.#iframe) return;
    clearTimeout(this.#timer);
    try {
      const doc = this.#iframe.contentDocument;
      const text = doc?.body?.textContent?.trim() ?? '';
      if (doc && !doc.title && text.length < 120 && /not available|not found|404|error/i.test(text)) { this.#setState('failed'); return; }
    } catch { /* cross-origin frame: cannot inspect, treat as loaded */ }
    this.#setState('ready');
  }

  #onMessage(event) {
    if (!this.#iframe) return;
    const msg = parseEmbedMessage(event, { origin: this.#opts.origin, source: this.#iframe.contentWindow });
    if (!msg) return;
    if (msg.type === 'ready') { clearTimeout(this.#timer); this.#setState('ready'); }
    else if (msg.type === 'close') this.close();
    else if (msg.type === 'title' && this.#titleEl) { this.#titleEl.textContent = msg.title; this.#iframe.title = msg.title; }
  }

  #focusables() { return [...this.#overlay.querySelectorAll(FOCUSABLE)].filter(n => !n.hasAttribute('data-sentinel') && !n.closest('[hidden]')); }

  #focusEdge(which) {
    const list = this.#focusables();
    const target = which === 'first' ? list[0] : list[list.length - 1];
    (target ?? this.#overlay).focus?.();
  }

  #onKey(e) {
    if (!this.#overlay) return;
    if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); if (!e.repeat) this.close(); return; }
    if (e.key !== 'Tab') return;
    const list = this.#focusables();
    if (!list.length) return;
    const active = document.activeElement;
    if (e.shiftKey && active === list[0]) { e.preventDefault(); this.#iframe.focus(); }
    else if (!e.shiftKey && active === list[list.length - 1]) { e.preventDefault(); this.#iframe.focus(); }
    else if (!this.#overlay.contains(active)) { e.preventDefault(); list[0].focus(); }
  }
}
