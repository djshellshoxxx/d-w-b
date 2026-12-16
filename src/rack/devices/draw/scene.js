// Scene model for the strongly visual surfaces inside rack screens (piano-roll thumbnail, envelope sketch,
// waveform, spectrum, meters, timelines). A scene is plain data: a viewBox plus keyed path layers and text
// labels. Draw functions are pure (numbers in, scene out) so they are unit-tested in node; `mountScene`
// turns a scene into an SVG once and `update` repaints only the layers whose path text changed.
// No markup is ever parsed from input: paths are built from clamped numbers, text goes through textContent
// (or is escaped in `sceneToSvg`). MIT licence.

/** The "no reading" glyph for every text readout that has no data. */
export const EM_DASH = '—';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_LAYERS = 24;
const MAX_TEXTS = 24;
const MAX_PATH = 400000;
const KEY = /^[a-z][a-z0-9-]{0,23}$/;

/**
 * Finite number or a fallback.
 * @param {any} v
 * @param {number} [d]
 * @returns {number}
 */
export const fin = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/**
 * Clamp into [lo, hi]; non-finite input becomes `lo`.
 * @param {number} v
 * @param {number} lo
 * @param {number} hi
 * @returns {number}
 */
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, fin(v, lo)));

/**
 * Compact coordinate text (2 decimals, no "-0").
 * @param {number} n
 * @returns {string}
 */
export const num = n => {
  const r = Math.round(fin(n) * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
};

/**
 * Path data for filled rectangles.
 * @param {Array<[number,number,number,number]>} rects `[x, y, w, h]`
 * @returns {string}
 */
export function rectsPath(rects) {
  let d = '';
  for (const [x, y, w, h] of rects) if (w > 0 && h > 0) d += `M${num(x)} ${num(y)}h${num(w)}v${num(h)}h${num(-w)}z`;
  return d;
}

/**
 * Path data for a polyline.
 * @param {Array<[number,number]>} points
 * @param {boolean} [close]
 * @returns {string}
 */
export function polylinePath(points, close = false) {
  let d = '';
  points.forEach(([x, y], i) => { d += `${i ? 'L' : 'M'}${num(x)} ${num(y)}`; });
  return d && close ? `${d}z` : d;
}

/**
 * Path data for separate line segments.
 * @param {Array<[number,number,number,number]>} segs `[x1, y1, x2, y2]`
 * @returns {string}
 */
export function segmentsPath(segs) {
  let d = '';
  for (const [x1, y1, x2, y2] of segs) d += `M${num(x1)} ${num(y1)}L${num(x2)} ${num(y2)}`;
  return d;
}

/**
 * Build a validated scene.
 * @param {number} w viewBox width
 * @param {number} h viewBox height
 * @param {Array<{key:string,cls:string,d:string}>} layers paint order = array order
 * @param {Array<{key:string,x:number,y:number,text:string,cls?:string,anchor?:'start'|'middle'|'end',size?:number}>} [texts]
 * @param {{label?:string,empty?:boolean}} [meta] `empty` = no data (honest dark state)
 * @returns {{w:number,h:number,layers:object[],texts:object[],label:string,empty:boolean}}
 */
export function scene(w, h, layers, texts = [], meta = {}) {
  const W = clamp(w, 1, 4000), H = clamp(h, 1, 4000);
  const seen = new Set();
  const lay = [];
  for (const l of layers.slice(0, MAX_LAYERS)) {
    if (!l || !KEY.test(l.key) || seen.has(l.key)) continue;
    seen.add(l.key);
    lay.push({ key: l.key, cls: String(l.cls ?? l.key).replace(/[^a-z0-9 -]/gi, '').slice(0, 40), d: typeof l.d === 'string' ? l.d.slice(0, MAX_PATH) : '' });
  }
  const txt = [];
  for (const t of texts.slice(0, MAX_TEXTS)) {
    if (!t || !KEY.test(t.key) || seen.has(t.key)) continue;
    seen.add(t.key);
    txt.push({ key: t.key, x: fin(t.x), y: fin(t.y), text: String(t.text ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 48), cls: String(t.cls ?? 'text').replace(/[^a-z0-9 -]/gi, '').slice(0, 40), anchor: t.anchor === 'middle' || t.anchor === 'end' ? t.anchor : 'start', size: clamp(t.size ?? 6, 2, 60) });
  }
  return { w: W, h: H, layers: lay, texts: txt, label: String(meta.label ?? '').slice(0, 160), empty: meta.empty === true };
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Serialise a scene to an SVG string (tests, static previews). All text is escaped.
 * @param {ReturnType<typeof scene>} sc
 * @returns {string}
 */
export function sceneToSvg(sc) {
  const paths = sc.layers.map(l => `<path class="l-${esc(l.cls)}" data-key="${l.key}" d="${esc(l.d)}"/>`).join('');
  const texts = sc.texts.map(t => `<text class="${esc(t.cls)}" data-key="${t.key}" x="${num(t.x)}" y="${num(t.y)}" font-size="${num(t.size)}" text-anchor="${t.anchor}">${esc(t.text)}</text>`).join('');
  return `<svg xmlns="${SVG_NS}" class="dwb-scene" viewBox="0 0 ${num(sc.w)} ${num(sc.h)}" role="img" aria-label="${esc(sc.label)}" data-empty="${sc.empty ? '1' : '0'}">${paths}${texts}</svg>`;
}

/**
 * Mount a scene into a host element as an SVG that can be repainted cheaply.
 * @param {HTMLElement} host element that receives the svg
 * @param {ReturnType<typeof scene>} sc first scene
 * @param {{preserve?:string, document?:Document}} [o] preserveAspectRatio (default "xMidYMid meet")
 * @returns {{svg:SVGElement, update:(next:ReturnType<typeof scene>)=>void, destroy:()=>void}}
 */
export function mountScene(host, sc, o = {}) {
  const doc = o.document ?? host.ownerDocument ?? document;
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'dwb-scene');
  svg.setAttribute('preserveAspectRatio', o.preserve ?? 'xMidYMid meet');
  svg.setAttribute('role', 'img');
  svg.setAttribute('focusable', 'false');
  const nodes = new Map();
  let signature = '';
  const apply = next => {
    svg.setAttribute('viewBox', `0 0 ${num(next.w)} ${num(next.h)}`);
    svg.setAttribute('aria-label', next.label);
    svg.dataset.empty = next.empty ? '1' : '0';
    const sig = next.layers.map(l => l.key).join(',') + '|' + next.texts.map(t => t.key).join(',');
    if (sig !== signature) {
      signature = sig;
      nodes.clear();
      svg.replaceChildren();
      for (const l of next.layers) { const n = doc.createElementNS(SVG_NS, 'path'); n.setAttribute('data-key', l.key); nodes.set(l.key, n); svg.append(n); }
      for (const t of next.texts) { const n = doc.createElementNS(SVG_NS, 'text'); n.setAttribute('data-key', t.key); nodes.set(t.key, n); svg.append(n); }
    }
    for (const l of next.layers) {
      const n = nodes.get(l.key);
      if (n.getAttribute('d') !== l.d) n.setAttribute('d', l.d);
      const cls = `l-${l.cls}`;
      if (n.getAttribute('class') !== cls) n.setAttribute('class', cls);
    }
    for (const t of next.texts) {
      const n = nodes.get(t.key);
      if (n.textContent !== t.text) n.textContent = t.text;
      n.setAttribute('x', num(t.x)); n.setAttribute('y', num(t.y)); n.setAttribute('font-size', num(t.size));
      n.setAttribute('text-anchor', t.anchor);
      if (n.getAttribute('class') !== t.cls) n.setAttribute('class', t.cls);
    }
  };
  apply(sc);
  host.replaceChildren(svg);
  return { svg, update: apply, destroy() { nodes.clear(); svg.remove(); } };
}
