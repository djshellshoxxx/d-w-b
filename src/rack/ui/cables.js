// CableLayer: one SVG overlay that draws every cable of the rack state between the measured jack
// elements (hanging cables with sag, plug ends, highlight and shadow layers) and lets the user patch:
// drag from either end, tap-tap, or keyboard (Enter on a jack arms it). Valid jacks glow, invalid dim,
// Esc cancels, dropping on nothing cancels. Measuring and drawing are batched in one rAF, and happen only when the
// patch changed or something moved a jack: a layout pass, scrolling, a flip, or a box beside a jack that changed size.
// MIT licence.
import { canConnect, portOf } from '../core/patch-graph.js';
import {
  cableCurve, curvePathD, cableKind, cableColor, CABLE_COLORS, hashSeed, clampToRect, portPhrase
} from './model.js';
import { setAttr, setStyle } from './dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DASH = { cv: '2 5', midi: '1 4', sidechain: '7 4', clock: '3 3', link: '', audio: '', effect: '' };
const SNAP = 20;
const SNAP_COARSE = 30;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const node = (tag, attrs) => {
  const n = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
};
const setAttrs = (n, attrs) => { for (const [k, v] of Object.entries(attrs)) setAttr(n, k, v); };
const show = (n, on) => setStyle(n, 'display', on ? null : 'none');

/**
 * Visible jack elements for a port reference, in L, R order.
 * @param {Map<string,HTMLElement[]>} index jack index (see CableLayer#reindex)
 * @param {{device:string,port:string}} ref
 * @returns {HTMLElement[]}
 */
export function jacksFor(index, ref) { return index.get(`${ref.device}\u0000${ref.port}`) ?? []; }

/**
 * Overlay that draws and edits cables.
 */
export class CableLayer {
  #root; #svg; #gCables; #gGhost; #tip; #opts;
  #state = null; #index = new Map(); #recs = new Map(); #frame = 0; #mode = 'all'; #selected = null;
  #ghostFrame = 0; #drag = null; #armed = null; #hot = new Set(); #ac = new AbortController(); #settling = false; #reduced = false; #ro;

  /**
   * @param {object} o
   * @param {HTMLElement} o.root positioned container the overlay fills (the `.dwb-rack`)
   * @param {() => object} o.getState latest rack state
   * @param {(cmd: object, meta?: object) => any} o.run dispatch wrapper returning a result (never throws)
   * @param {(text: string) => void} [o.announce] screen-reader status
   * @param {boolean} [o.reducedMotion] disable the settle animation
   */
  constructor(o) {
    this.#opts = o;
    this.#root = o.root;
    this.#reduced = o.reducedMotion === true;
    this.#svg = node('svg', { class: 'dwb-cables', 'aria-hidden': 'false', role: 'group', 'aria-label': 'Cables' });
    this.#gCables = node('g', { class: 'cables' });
    this.#gGhost = node('g', { class: 'ghost' });
    this.#svg.append(this.#gCables, this.#gGhost);
    this.#root.append(this.#svg);
    this.#tip = document.createElement('div');
    this.#tip.className = 'dwb-tip';
    this.#tip.setAttribute('role', 'tooltip');
    this.#tip.hidden = true;
    this.#root.append(this.#tip);
    const { signal } = this.#ac;
    this.#root.addEventListener('pointerdown', e => this.#pointerDown(e), { signal });
    this.#root.addEventListener('keydown', e => this.#keyDown(e), { signal });
    this.#root.addEventListener('scroll', () => this.schedule(), { capture: true, passive: true, signal });
    // A unit that comes into view is laid out only then.
    this.#root.addEventListener('contentvisibilityautostatechange', () => this.schedule(), { capture: true, signal });
    document.fonts?.addEventListener('loadingdone', () => this.schedule(), { signal });
    this.#ro = new ResizeObserver(() => this.schedule());
    this.#svg.addEventListener('pointerover', e => this.#hover(e, true), { signal });
    this.#svg.addEventListener('pointerout', e => this.#hover(e, false), { signal });
    this.#svg.addEventListener('focusin', e => this.#hover(e, true), { signal });
    this.#svg.addEventListener('focusout', e => this.#hover(e, false), { signal });
    this.#svg.addEventListener('keydown', e => this.#cableKey(e), { signal });
    this.#root.addEventListener('click', e => this.#click(e), { signal });
  }

  /** Cable display mode: 'all' | 'dim' (dim cables not touching the selection) | 'selected' (only selection) | 'hidden'. */
  get mode() { return this.#mode; }
  set mode(value) {
    this.#mode = ['all', 'dim', 'selected', 'hidden'].includes(value) ? value : 'all';
    this.#root.dataset.cables = this.#mode;
    this.schedule();
  }

  /** Id of the selected cable or null. */
  get selected() { return this.#selected; }

  /**
   * Give the layer a new rack state (keyed diff of cable elements). Redraws when the patch or the selection changed.
   * @param {object} state
   */
  update(state) {
    const prior = this.#state;
    let redraw = prior?.cables !== state.cables || prior.selection !== state.selection;
    this.#state = state;
    const ids = new Set(state.cables.map(c => c.id));
    for (const [id, rec] of this.#recs) if (!ids.has(id)) { rec.g.remove(); this.#recs.delete(id); if (this.#selected === id) this.#selected = null; }
    for (const cable of state.cables) {
      let rec = this.#recs.get(cable.id);
      const kind = cableKind(state, cable);
      if (!rec) { rec = this.#build(cable); this.#recs.set(cable.id, rec); this.#gCables.append(rec.g); rec.born = performance.now(); }
      else if (rec.cable !== cable) rec.born = performance.now();
      rec.cable = cable;
      if (rec.kind !== kind) { rec.kind = kind; this.#paint(rec); redraw = true; }
      setAttr(rec.g, 'aria-label', `Cable: ${portPhrase(state, cable.from)} to ${portPhrase(state, cable.to)}. Press Delete to remove.`);
    }
    // keep draw order = state order so later cables cross earlier ones consistently
    let prev = null;
    for (const cable of state.cables) { const rec = this.#recs.get(cable.id); if (prev ? prev.nextSibling !== rec.g : this.#gCables.firstChild !== rec.g) this.#gCables.insertBefore(rec.g, prev ? prev.nextSibling : this.#gCables.firstChild); prev = rec.g; }
    // roving tab stop: exactly one cable is reachable with Tab, arrows move between the others
    if (!state.cables.some(c => this.#recs.get(c.id)?.g.tabIndex === 0) && state.cables.length) this.#recs.get(state.cables[0].id).g.tabIndex = 0;
    if (redraw) this.schedule();
  }

  /** Rebuild the jack index (call when rear panels were created or destroyed). */
  invalidate() { this.#index = null; this.schedule(); }

  /** Request one batched measure + draw on the next animation frame. */
  schedule() {
    if (this.#frame || typeof requestAnimationFrame !== 'function') return;
    this.#frame = requestAnimationFrame(() => { this.#frame = 0; this.#draw(); });
  }

  /** While a cable is dragged only the ghost moves: skip re-measuring every jack and cable. */
  #scheduleGhost() {
    if (this.#frame || this.#ghostFrame || typeof requestAnimationFrame !== 'function') return;
    this.#ghostFrame = requestAnimationFrame(() => { this.#ghostFrame = 0; this.#drawGhost(); });
  }

  /**
   * Select a cable (or clear with null).
   * @param {string|null} id
   */
  select(id) {
    this.#selected = id && this.#recs.has(id) ? id : null;
    for (const [cid, rec] of this.#recs) rec.g.dataset.selected = cid === this.#selected ? '1' : '0';
    if (this.#selected) this.#opts.announce?.(`Selected cable ${this.#recs.get(this.#selected).g.getAttribute('aria-label').replace(/ Press Delete.*/, '')}`);
  }

  /** Cancel any drag or armed patch. */
  cancel() { this.#endPatch(); }

  /** Remove listeners and DOM. */
  destroy() { this.#ac.abort(); cancelAnimationFrame(this.#frame); cancelAnimationFrame(this.#ghostFrame); this.#ro.disconnect(); this.#svg.remove(); this.#tip.remove(); }

  // ------------------------------------------------------------------ building

  #build(cable) {
    const g = node('g', { class: 'dwb-cable', 'data-id': cable.id, role: 'button', tabindex: '-1' });
    const rec = { g, cable, kind: '', seed: hashSeed(cable.id), born: 0, strands: [], plugs: [], hit: node('path', { class: 'hit' }) };
    for (let i = 0; i < 2; i++) {
      const strand = { shadow: node('path', { class: 'shadow' }), edge: node('path', { class: 'edge' }), body: node('path', { class: 'body' }), shine: node('path', { class: 'shine' }), stripe: node('path', { class: 'stripe' }) };
      rec.strands.push(strand);
      g.append(strand.shadow, strand.edge, strand.body, strand.shine, strand.stripe);
    }
    for (let i = 0; i < 4; i++) {
      const shell = node('line', { class: 'plug shell', 'data-end': i < 2 ? 'from' : 'to' }), metal = node('line', { class: 'plug metal', 'data-end': i < 2 ? 'from' : 'to' });
      rec.plugs.push({ shell, metal }); g.append(shell, metal);
    }
    g.append(rec.hit);
    return rec;
  }

  #paint(rec) {
    const base = CABLE_COLORS[rec.kind] ?? CABLE_COLORS.audio;
    const body = cableColor(base, rec.seed), edge = cableColor(base, rec.seed, -22), shine = cableColor(base, rec.seed, 26);
    rec.colors = { body, edge, shine };
    for (const s of rec.strands) {
      s.body.setAttribute('stroke', body); s.edge.setAttribute('stroke', edge); s.shine.setAttribute('stroke', shine);
      const dash = DASH[rec.kind] ?? '';
      if (dash) s.stripe.setAttribute('stroke-dasharray', dash); else s.stripe.removeAttribute('stroke-dasharray');
    }
  }

  #reindex() {
    const index = new Map();
    for (const el of this.#root.querySelectorAll('.dwb-jack[data-device][data-port]')) {
      const key = `${el.dataset.device}\u0000${el.dataset.port}`;
      const list = index.get(key);
      if (list) list.push(el); else index.set(key, [el]);
    }
    for (const list of index.values()) list.sort((a, b) => (a.dataset.channel === 'R') - (b.dataset.channel === 'R'));
    this.#index = index;
    this.#watch();
    return index;
  }

  /**
   * Nothing tells that a jack moved, but whatever moves it inside its unit is a box beside it (or beside one it sits
   * in) that changed size. A rear panel never changes after it was built, so its pads are enough. The cabinet clips.
   */
  #watch() {
    this.#ro.disconnect();
    const boxes = new Set();
    for (const list of this.#index.values()) for (const jack of list) {
      const unit = jack.closest('.dwb-unit'), rear = jack.closest('.dwb-face--rear') !== null;
      for (const box of [unit, jack.closest('.dwb-cabinet')]) if (box) boxes.add(box);
      for (let el = jack; el && el !== unit && !el.classList.contains('dwb-panel__body'); el = el.parentElement) {
        if (rear && !el.parentElement?.classList.contains('dwb-panel__body')) continue;
        for (const box of el.parentElement?.children ?? []) boxes.add(box);
      }
    }
    for (const box of boxes) this.#ro.observe(box);
  }

  /** A jack is visible when its face is the one showing (front jack in a front unit, rear jack in a rear unit). */
  #visible(el) {
    const unit = el.closest('.dwb-unit');
    if (!unit) return true;
    const rearFace = el.closest('.dwb-face--rear') !== null;
    return (unit.dataset.side === 'rear') === rearFace;
  }

  #anchor(el, origin, scale) {
    const r = el.getBoundingClientRect();
    const cab = el.closest('.dwb-cabinet');
    if (!r.width && !r.height) {
      const u = el.closest('.dwb-unit')?.getBoundingClientRect();
      if (!u) return null;
      const p = clampToRect({ x: u.left + u.width / 2, y: u.top + u.height / 2 }, cab ? cab.getBoundingClientRect() : u);
      return { x: p.x - origin.left, y: p.y - origin.top, off: true, w: 8 * scale };
    }
    const c = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    const cr = cab?.getBoundingClientRect();
    if (cr) {
      const p = clampToRect(c, { left: cr.left + 2, right: cr.right - 2, top: cr.top + 2, bottom: cr.bottom - 2 });
      if (p.clamped) return { x: p.x - origin.left, y: p.y - origin.top, off: true, w: r.width };
    }
    return { x: c.x - origin.left, y: c.y - origin.top, off: false, w: r.width };
  }

  // ------------------------------------------------------------------ drawing

  #scale() {
    const cab = this.#root.querySelector('.dwb-cabinet');
    const mm = cab ? parseFloat(getComputedStyle(cab).getPropertyValue('--mm')) : 1;
    return Number.isFinite(mm) && mm > 0 ? mm : 1;
  }

  #draw() {
    if (!this.#state) return;
    // A front that is loaded late replaces its placeholder, jacks included.
    if (this.#index && [...this.#index.values()].some(list => list.some(el => !el.isConnected))) this.#index = null;
    const index = this.#index ?? this.#reindex();
    const origin = this.#svg.getBoundingClientRect();
    const scale = this.#scale();
    const w = clamp(4.4 * scale, 3, 8);
    const state = this.#state;
    const selection = new Set(state.selection ?? []);
    const now = performance.now();
    let settling = false;
    const dense = state.cables.length > 120;
    for (const cable of state.cables) {
      const rec = this.#recs.get(cable.id);
      if (!rec) continue;
      const fromJacks = jacksFor(index, cable.from).filter(el => this.#visible(el));
      const toJacks = jacksFor(index, cable.to).filter(el => this.#visible(el));
      const hidden = this.#mode === 'hidden' || !fromJacks.length || !toJacks.length || (this.#drag?.cable?.id === cable.id)
        || (this.#mode === 'selected' && selection.size > 0 && !selection.has(cable.from.device) && !selection.has(cable.to.device));
      show(rec.g, !hidden);
      if (hidden) continue;
      setAttr(rec.g, 'data-dim', this.#mode === 'dim' && selection.size > 0 && !selection.has(cable.from.device) && !selection.has(cable.to.device) ? '1' : '0');
      const strands = dense ? 1 : Math.max(fromJacks.length, toJacks.length);
      const age = (now - rec.born) / 1000;
      const swinging = !this.#reduced && age < 0.9;
      const settle = swinging ? Math.exp(-7 * age) * Math.cos(16 * age) : 0;
      if (swinging) settling = true;
      const tension = 1 + 0.55 * settle;
      let mid = null;
      for (let i = 0; i < 2; i++) {
        const s = rec.strands[i];
        const on = i < strands;
        for (const k of ['shadow', 'edge', 'body', 'shine']) show(s[k], on);
        show(s.stripe, on && DASH[rec.kind]);
        if (!on) continue;
        const a = this.#anchor(fromJacks[Math.min(i, fromJacks.length - 1)], origin, scale), b = this.#anchor(toJacks[Math.min(i, toJacks.length - 1)], origin, scale);
        if (!a || !b) { show(rec.g, false); break; }
        const plug = Math.max(6, 6.5 * scale);
        const p0 = { x: a.x, y: a.y + (a.off ? 0 : plug) }, p1 = { x: b.x, y: b.y + (b.off ? 0 : plug) };
        const curve = cableCurve(p0, p1, { tension, scale, seed: rec.seed });
        const d = curvePathD(curve);
        const strandW = strands > 1 ? w * 0.74 : w;
        setAttrs(s.shadow, { d, 'stroke-width': (strandW * 1.5).toFixed(2), transform: `translate(${(1.2 * scale).toFixed(1)} ${(2.4 * scale).toFixed(1)})` });
        setAttrs(s.edge, { d, 'stroke-width': strandW.toFixed(2) });
        setAttrs(s.body, { d, 'stroke-width': (strandW * 0.68).toFixed(2) });
        setAttrs(s.shine, { d, 'stroke-width': (strandW * 0.2).toFixed(2), transform: `translate(${(-strandW * 0.16).toFixed(2)} ${(-strandW * 0.2).toFixed(2)})` });
        setAttrs(s.stripe, { d, 'stroke-width': (strandW * 0.18).toFixed(2) });
        for (const [pt, j] of [[a, 0], [b, 2]]) {
          const pl = rec.plugs[j + i];
          const dim = pt.off;
          for (const [part, len, width] of [['shell', plug, strandW * 1.5], ['metal', plug * 0.4, strandW * 0.9]]) {
            const l = pl[part];
            setAttrs(l, { x1: pt.x.toFixed(1), y1: pt.y.toFixed(1), x2: pt.x.toFixed(1), y2: (pt.y + len).toFixed(1), 'stroke-width': width.toFixed(2) });
            show(l, !dim);
          }
        }
        if (i === 0) mid = { d, hit: curve };
      }
      for (let j = strands; j < 2; j++) for (const k of ['from', 'to']) { const pl = rec.plugs[(k === 'from' ? 0 : 2) + j]; show(pl.shell, false); show(pl.metal, false); }
      if (mid) setAttr(rec.hit, 'd', mid.d);
    }
    if (this.#drag) this.#drawGhost();
    if (settling) { this.#settling = true; this.schedule(); } else this.#settling = false;
  }

  // ------------------------------------------------------------------ hover / tooltip / selection

  #recOf(target) { const g = target.closest?.('.dwb-cable'); return g ? this.#recs.get(g.dataset.id) : null; }

  #hover(e, on) {
    if (this.#drag) return;
    const rec = this.#recOf(e.target);
    for (const j of this.#hot) delete j.dataset.hot;
    this.#hot.clear();
    for (const r of this.#recs.values()) if (r.g.dataset.hot) delete r.g.dataset.hot;
    if (!rec || !on) { this.#tip.hidden = true; return; }
    rec.g.dataset.hot = '1';
    for (const ref of [rec.cable.from, rec.cable.to]) for (const j of jacksFor(this.#index ?? this.#reindex(), ref)) { j.dataset.hot = '1'; this.#hot.add(j); }
    const text = `${portPhrase(this.#state, rec.cable.from)} → ${portPhrase(this.#state, rec.cable.to)}`;
    this.#tip.textContent = text;
    this.#tip.hidden = false;
    const at = e.clientX !== undefined && e.clientX !== 0 ? { x: e.clientX, y: e.clientY } : (() => { const r = rec.g.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })();
    this.#tip.style.left = `${clamp(at.x + 12, 4, innerWidth - 300)}px`;
    this.#tip.style.top = `${clamp(at.y + 14, 4, innerHeight - 40)}px`;
  }

  #click(e) {
    const hit = e.target.closest?.('.dwb-cable');
    if (hit && !this.#drag && !this.#jackUnder(e)) { const rec = this.#recOf(hit); this.select(rec.cable.id); hit.focus?.({ preventScroll: true }); this.#hover(e, true); return; }
  }

  #cableKey(e) {
    const rec = this.#recOf(e.target);
    if (!rec) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      const result = this.#opts.run({ type: 'disconnect', id: rec.cable.id });
      if (result?.ok !== false) this.#opts.announce?.(`Removed cable ${portPhrase(this.#state, rec.cable.from)} to ${portPhrase(this.#state, rec.cable.to)}`);
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.select(rec.cable.id); return; }
    const order = [...this.#recs.values()].filter(r => r.g.style.display !== 'none');
    const at = order.indexOf(rec);
    const next = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: order.length - 1 }[e.key];
    if (next === undefined || !order.length) return;
    e.preventDefault();
    const target = order[clamp(next, 0, order.length - 1)];
    for (const r of order) r.g.tabIndex = r === target ? 0 : -1;
    target.g.focus({ preventScroll: true });
    this.select(target.cable.id);
  }

  // ------------------------------------------------------------------ patching

  /** Endpoint reference of a jack element. */
  #ref(el) { return { device: el.dataset.device, port: el.dataset.port }; }

  #portOf(ref) { return portOf(this.#state, ref); }

  /** Validity of connecting the fixed end with a candidate jack, orientation resolved. */
  #check(fixed, jack, ignoreId) {
    const ref = this.#ref(jack);
    if (ref.device === fixed.ref.device && ref.port === fixed.ref.port) return { ok: false, reason: 'same-port', message: 'Same jack.' };
    const from = fixed.dir === 'out' ? fixed.ref : ref, to = fixed.dir === 'out' ? ref : fixed.ref;
    const base = ignoreId ? { devices: this.#state.devices, cables: this.#state.cables.filter(c => c.id !== ignoreId) } : this.#state;
    const wantDir = fixed.dir === 'out' ? 'in' : 'out';
    if (jack.dataset.dir !== wantDir) return { ok: false, reason: wantDir === 'in' ? 'not-input' : 'not-output', message: wantDir === 'in' ? 'Cables end at an input.' : 'Cables start at an output.' };
    return canConnect(base, from, to, { dualMono: 'auto', replace: true });
  }

  #markTargets(fixed, ignoreId) {
    const targets = new Map();
    for (const list of (this.#index ?? this.#reindex()).values()) for (const el of list) {
      if (!this.#visible(el)) continue;
      const check = this.#check(fixed, el, ignoreId);
      targets.set(el, check);
      el.dataset.drop = check.ok ? (check.replaces?.length ? 'replace' : 'ok') : 'no';
    }
    this.#root.dataset.patching = '1';
    return targets;
  }

  #clearMarks() {
    for (const el of this.#root.querySelectorAll('.dwb-jack[data-drop], .dwb-jack[data-armed]')) { delete el.dataset.drop; delete el.dataset.armed; }
    delete this.#root.dataset.patching;
  }

  /**
   * Hit areas (24 px mouse, 44 px touch) overlap neighbouring jacks on a dense rear panel, so the element under
   * the pointer is not necessarily the jack the pointer is centred on: pick the visible jack of the same unit
   * whose centre is nearest to the pointer.
   */
  #pickJack(e, hit) {
    if (!hit) return hit;
    let best = hit, bestD = Infinity;
    for (const j of (hit.closest('.dwb-unit') ?? this.#root).querySelectorAll('.dwb-jack')) {
      if (j.checkVisibility && !j.checkVisibility({ visibilityProperty: true })) continue;
      const r = j.getBoundingClientRect();
      if (!r.width) continue;
      const d = Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
      if (d < bestD) { bestD = d; best = j; }
    }
    return best;
  }

  /** A cable's 18 px hit stroke can lie over a jack: the jack right below the cable body still wins. */
  #jackUnder(e) {
    if (!e.target.closest?.('.dwb-cable .hit')) return null;
    for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
      if (el.closest?.('.dwb-cables')) continue;
      return el.closest?.('.dwb-jack') ?? null;
    }
    return null;
  }

  #pointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (this.#drag) return;
    const plugEl = e.target.closest?.('.dwb-cable .plug');
    const jackEl = this.#pickJack(e, e.target.closest?.('.dwb-jack') ?? (plugEl ? null : this.#jackUnder(e)));
    if (!this.#state || (!plugEl && !jackEl)) { if (this.#armed && !jackEl) this.#endPatch(); return; }
    let start = null;
    if (plugEl) {
      const rec = this.#recOf(plugEl);
      const end = plugEl.dataset.end;
      const fixedRef = end === 'from' ? rec.cable.to : rec.cable.from;
      start = { fixed: { ref: fixedRef, dir: end === 'from' ? 'in' : 'out' }, cable: rec.cable, moving: end, origin: jacksFor(this.#index ?? this.#reindex(), end === 'from' ? rec.cable.from : rec.cable.to)[0] };
    } else {
      const ref = this.#ref(jackEl), dir = jackEl.dataset.dir;
      const cables = this.#state.cables.filter(c => (dir === 'in' ? c.to : c.from).device === ref.device && (dir === 'in' ? c.to : c.from).port === ref.port);
      if (this.#armed) { this.#completeArmed(jackEl); e.preventDefault(); return; }
      if (cables.length === 1 && (dir === 'in' || e.shiftKey)) {
        const c = cables[0];
        start = { fixed: { ref: dir === 'in' ? c.from : c.to, dir: dir === 'in' ? 'out' : 'in' }, cable: c, moving: dir === 'in' ? 'to' : 'from', origin: jackEl };
      } else start = { fixed: { ref, dir }, cable: null, moving: dir === 'out' ? 'to' : 'from', origin: jackEl };
    }
    this.#drag = { ...start, id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, targets: null, hover: null, point: { x: e.clientX, y: e.clientY }, coarse: e.pointerType !== 'mouse', source: jackEl ?? plugEl };
    const move = ev => this.#pointerMove(ev), up = ev => this.#pointerUp(ev), cancel = () => this.#endPatch();
    this.#drag.off = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', cancel); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    e.preventDefault();
  }

  #pointerMove(e) {
    const d = this.#drag;
    if (!d || e.pointerId !== d.id) return;
    d.point = { x: e.clientX, y: e.clientY };
    let first = false;
    if (!d.moved) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
      d.moved = true;
      first = true;
      d.targets = this.#markTargets(d.fixed, d.cable?.id);
      if (d.cable) { this.#recs.get(d.cable.id).g.style.display = 'none'; }
      this.#tip.hidden = true;
    }
    const radius = d.coarse ? SNAP_COARSE : SNAP;
    let best = null, bestDist = radius;
    for (const [el, check] of d.targets) {
      if (!check.ok) continue;
      const r = el.getBoundingClientRect();
      const dist = Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
      if (dist < bestDist) { best = el; bestDist = dist; }
    }
    if (d.hover !== best) { d.hover?.removeAttribute('data-hot'); if (best) best.dataset.hot = '1'; d.hover = best; }
    if (first) this.schedule(); else this.#scheduleGhost();
  }

  #pointerUp(e) {
    const d = this.#drag;
    if (!d || e.pointerId !== d.id) return;
    d.off();
    if (!d.moved) {
      // a press without movement: arm (tap-tap) from an unconnected jack, or select the cable under a connected one
      this.#drag = null;
      const jack = d.source.closest?.('.dwb-jack');
      if (jack) {
        const ref = this.#ref(jack), dir = jack.dataset.dir;
        const cables = this.#state.cables.filter(c => (dir === 'in' ? c.to : c.from).device === ref.device && (dir === 'in' ? c.to : c.from).port === ref.port);
        if (cables.length) { this.select(cables[0].id); this.#recs.get(cables[0].id)?.g.focus?.({ preventScroll: true }); }
        else this.#arm(jack);
      }
      this.schedule(); // a redraw during the press hides the cable that is held
      return;
    }
    const target = d.hover;
    const check = target ? d.targets.get(target) : null;
    this.#drag = null;
    this.#clearMarks();
    this.#gGhost.replaceChildren();
    if (d.cable) { const rec = this.#recs.get(d.cable.id); if (rec) rec.g.style.display = ''; }
    if (!target || !check?.ok || target === d.origin) { if (target !== d.origin) this.#opts.announce?.('Cable not connected'); this.schedule(); return; }
    this.#commit(d.fixed, this.#ref(target), check, d.cable);
  }

  #commit(fixed, targetRef, check, existing) {
    const from = fixed.dir === 'out' ? fixed.ref : targetRef, to = fixed.dir === 'out' ? targetRef : fixed.ref;
    const connect = { type: 'connect', from, to };
    if (check.dualMono) connect.dualMono = true;
    if (check.replaces?.length) connect.replace = true;
    const cmd = existing ? { type: 'batch', commands: [{ type: 'disconnect', id: existing.id }, connect] } : connect;
    const result = this.#opts.run(cmd, { label: 'Patch cable' });
    if (result?.ok !== false) this.#opts.announce?.(`Connected ${portPhrase(this.#state, from)} to ${portPhrase(this.#state, to)}`);
    this.#clearMarks();
    this.schedule(); // a refused cable goes back to where it was
    return result;
  }

  #endPatch() {
    if (this.#drag) { this.#drag.off?.(); if (this.#drag.cable) { const rec = this.#recs.get(this.#drag.cable.id); if (rec) rec.g.style.display = ''; } this.#drag = null; }
    if (this.#armed || this.#root.dataset.patching) this.#opts.announce?.('Patching cancelled');
    this.#armed = null;
    this.#clearMarks();
    this.#gGhost.replaceChildren();
    this.schedule();
  }

  #arm(jack) {
    const ref = this.#ref(jack);
    this.#armed = { fixed: { ref, dir: jack.dataset.dir }, source: jack };
    this.#armed.targets = this.#markTargets(this.#armed.fixed);
    jack.dataset.armed = '1';
    this.#opts.announce?.(`${portPhrase(this.#state, ref)} selected. Choose a highlighted ${jack.dataset.dir === 'out' ? 'input' : 'output'} jack, or press Escape to cancel.`);
  }

  #completeArmed(jack) {
    const armed = this.#armed;
    if (!armed) return;
    if (jack === armed.source) { this.#endPatch(); return; }
    const check = armed.targets.get(jack) ?? this.#check(armed.fixed, jack);
    if (!check.ok) { this.#opts.announce?.(check.message || 'That jack cannot be connected.'); return; }
    this.#armed = null;
    this.#commit(armed.fixed, this.#ref(jack), check, null);
  }

  #keyDown(e) {
    if (e.key === 'Escape' && (this.#drag || this.#armed)) { e.preventDefault(); e.stopPropagation(); this.#endPatch(); return; }
    const jack = e.target.closest?.('.dwb-jack');
    if (!jack || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (this.#armed) this.#completeArmed(jack); else this.#arm(jack);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      const ref = this.#ref(jack);
      if (!this.#state.cables.some(c => (c.from.device === ref.device && c.from.port === ref.port) || (c.to.device === ref.device && c.to.port === ref.port))) return;
      const result = this.#opts.run({ type: 'disconnect', device: ref.device, port: ref.port });
      if (result?.ok !== false) this.#opts.announce?.(`Disconnected ${portPhrase(this.#state, ref)}`);
    }
  }

  #drawGhost() {
    const d = this.#drag;
    if (!d?.moved) return;
    const origin = this.#svg.getBoundingClientRect();
    const scale = this.#scale();
    const anchorEl = d.cable ? jacksFor(this.#index ?? this.#reindex(), d.fixed.ref)[0] : d.origin;
    const fixedEl = jacksFor(this.#index ?? this.#reindex(), d.fixed.ref)[0] ?? anchorEl;
    if (!fixedEl) return;
    const a = this.#anchor(fixedEl, origin, scale);
    let b = { x: d.point.x - origin.left, y: d.point.y - origin.top };
    if (d.hover) { const r = d.hover.getBoundingClientRect(); b = { x: r.left + r.width / 2 - origin.left, y: r.top + r.height / 2 - origin.top }; }
    const kind = d.cable ? this.#recs.get(d.cable.id)?.kind ?? 'audio' : this.#kindOf(d.fixed.ref);
    const base = CABLE_COLORS[kind] ?? CABLE_COLORS.audio;
    const w = clamp(4.4 * scale, 3, 8);
    const [s, e] = d.fixed.dir === 'out' ? [a, b] : [b, a];
    const curve = cableCurve({ x: s.x, y: s.y + (d.fixed.dir === 'out' ? 6 * scale : 0) }, { x: e.x, y: e.y + (d.fixed.dir === 'in' ? 6 * scale : 0) }, { tension: 1.4, scale, seed: 0.5 });
    const dstr = curvePathD(curve);
    if (!this.#gGhost.firstChild) {
      const g = node('g', { class: 'dwb-cable', 'data-ghost': '1' });
      for (const cls of ['shadow', 'edge', 'body', 'shine']) g.append(node('path', { class: cls }));
      this.#gGhost.append(g);
    }
    const [shadow, edge, body, shine] = this.#gGhost.firstChild.children;
    shadow.setAttribute('d', dstr); shadow.setAttribute('stroke-width', (w * 1.5).toFixed(2)); shadow.setAttribute('transform', `translate(${1.2 * scale} ${2.4 * scale})`);
    edge.setAttribute('d', dstr); edge.setAttribute('stroke-width', w.toFixed(2)); edge.setAttribute('stroke', cableColor(base, 0.5, -22));
    body.setAttribute('d', dstr); body.setAttribute('stroke-width', (w * 0.68).toFixed(2)); body.setAttribute('stroke', cableColor(base, 0.5));
    shine.setAttribute('d', dstr); shine.setAttribute('stroke-width', (w * 0.2).toFixed(2)); shine.setAttribute('stroke', cableColor(base, 0.5, 26)); shine.setAttribute('transform', `translate(${-w * 0.16} ${-w * 0.2})`);
  }

  #kindOf(ref) {
    const port = this.#portOf(ref);
    if (!port) return 'audio';
    if (port.type === 'link' || port.type === 'midi') return port.type;
    if (port.type === 'cv') return /clock|sync/.test(port.id) ? 'clock' : 'cv';
    return port.sidechain ? 'sidechain' : 'audio';
  }
}
