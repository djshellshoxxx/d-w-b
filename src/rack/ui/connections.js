// Connections list: the same cable graph as the rear view, as an accessible table with delete buttons
// and an "add connection" form (two selects). Keyboard- and screen-reader-complete: patching never
// needs a pointer. MIT licence.
import { canConnect } from '../core/patch-graph.js';
import { connectionRows, portOptions, decodePortValue, cableColor, CABLE_COLORS, hashSeed } from './model.js';
import { sameReading, setAttr, setProp, setText } from './dom.js';

const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : String(v));
  for (const kid of kids) if (kid !== null && kid !== undefined) n.append(kid);
  return n;
};

const TYPE_TEXT = { audio: 'Audio', effect: 'Audio (effect)', cv: 'CV / gate', midi: 'MIDI', sidechain: 'Sidechain', clock: 'Clock', link: 'Session link' };

/**
 * Accessible Connections table + add form bound to the rack state through `run`.
 */
export class ConnectionsPanel {
  #getState; #run; #announce; #onSelect; #rows = new Map(); #state = null; #ac = new AbortController();
  #tbody; #caption; #from; #to; #msg; #selected = null; #offered = new Map();

  /**
   * @param {object} o
   * @param {() => object} o.getState latest rack state
   * @param {(cmd: object, meta?: object) => any} o.run dispatch wrapper (never throws; `{ok:false,error}` on failure)
   * @param {(text: string) => void} [o.announce] polite live-region announcer
   * @param {(cableId: string|null) => void} [o.onSelect] called when a row is chosen
   */
  constructor({ getState, run, announce, onSelect }) {
    this.#getState = getState; this.#run = run; this.#announce = announce ?? (() => {}); this.#onSelect = onSelect ?? (() => {});
    this.#caption = el('caption', { class: 'dwb-conn__caption' });
    this.#tbody = el('tbody');
    const table = el('table', { 'aria-label': 'Cable connections' }, this.#caption,
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Source'), el('th', { scope: 'col' }, 'Destination'), el('th', { scope: 'col' }, 'Type'), el('th', { scope: 'col' }, el('span', { class: 'dwb-sr' }, 'Actions')))), this.#tbody);
    this.#from = el('select', { id: `dwb-from-${Math.random().toString(36).slice(2, 8)}` });
    this.#to = el('select', { id: `dwb-to-${Math.random().toString(36).slice(2, 8)}` });
    this.#msg = el('p', { class: 'msg', role: 'status', 'aria-live': 'polite' });
    const submit = el('button', { type: 'submit', 'data-primary': '' }, 'Connect');
    const form = el('form', { 'aria-label': 'Add a connection' },
      el('label', {}, 'From (output)', this.#from), el('label', {}, 'To (input)', this.#to), submit, this.#msg);
    this.el = el('div', { class: 'dwb-conn' }, el('div', { class: 'dwb-conn__scroll' }, table), form);
    const { signal } = this.#ac;
    this.#from.addEventListener('change', () => this.#fillTo(), { signal });
    form.addEventListener('submit', e => { e.preventDefault(); this.#submit(); }, { signal });
    this.#tbody.addEventListener('click', e => {
      const btn = e.target.closest('button[data-id]');
      if (btn) this.#remove(btn.dataset.id, btn);
      else { const tr = e.target.closest('tr[data-id]'); if (tr) this.select(tr.dataset.id); }
    }, { signal });
  }

  /**
   * Mark a cable row as selected (mirrors the cable layer selection).
   * @param {string|null} id
   */
  select(id) {
    this.#selected = id;
    for (const [rid, row] of this.#rows) setProp(row.dataset, 'selected', rid === id ? '1' : '0');
    this.#onSelect(id);
  }

  /**
   * Re-render rows and option lists for a new state (keyed: unchanged rows keep their DOM).
   * @param {object} state
   */
  update(state) {
    const prev = this.#state;
    this.#state = state;
    const rows = connectionRows(state);
    setText(this.#caption, `Connections (${rows.length})`);
    const seen = new Set();
    let before = null;
    for (const row of rows) {
      seen.add(row.id);
      let tr = this.#rows.get(row.id);
      const key = `${row.from}|${row.to}|${row.kind}`;
      if (!tr) { tr = this.#buildRow(row); this.#rows.set(row.id, tr); }
      else if (tr.dataset.key !== key) {
        // The cell of the Delete button stays: it may be pressed, or hold the focus.
        const fresh = this.#buildRow(row), label = fresh.querySelector('button').getAttribute('aria-label');
        for (let i = 0; i < 3; i++) tr.cells[i].replaceWith(fresh.cells[0]);
        setAttr(tr.querySelector('button'), 'aria-label', label);
        tr.dataset.key = key;
      }
      setProp(tr.dataset, 'selected', row.id === this.#selected ? '1' : '0');
      const expected = before ? before.nextSibling : this.#tbody.firstChild;
      if (expected !== tr) this.#tbody.insertBefore(tr, expected);
      before = tr;
    }
    for (const [id, tr] of this.#rows) if (!seen.has(id)) { tr.remove(); this.#rows.delete(id); }
    if (!rows.length && !this.#tbody.querySelector('.empty')) this.#tbody.replaceChildren(el('tr', { class: 'empty' }, el('td', { colspan: '4' }, 'No cables yet. Use the form below to connect two jacks.')));
    else if (rows.length) this.#tbody.querySelector('.empty')?.remove();
    if (!prev || prev.devices !== state.devices || prev.cables !== state.cables) this.#fillFrom();
  }

  /** Remove listeners. */
  destroy() { this.#ac.abort(); this.el.remove(); }

  #buildRow(row) {
    const color = cableColor(CABLE_COLORS[row.kind] ?? CABLE_COLORS.audio, hashSeed(row.id));
    const del = el('button', { type: 'button', 'data-id': row.id, 'aria-label': `Disconnect ${row.from} from ${row.to}` }, 'Delete');
    const tr = el('tr', { 'data-id': row.id, 'data-key': `${row.from}|${row.to}|${row.kind}` },
      el('td', {}, row.from), el('td', {}, row.to), el('td', {}, el('span', { class: 'chip', style: `background:${color}`, 'aria-hidden': 'true' }), TYPE_TEXT[row.kind] ?? row.kind), el('td', {}, del));
    return tr;
  }

  #fillFrom() {
    const state = this.#state;
    this.#fill(this.#from, 'Choose an output...', portOptions(state, 'out'));
    this.#fillTo();
  }

  #fillTo() {
    const state = this.#state;
    const other = decodePortValue(this.#from.value);
    this.#fill(this.#to, other ? 'Choose a compatible input...' : 'Choose an input...', portOptions(state, 'in', other), true);
  }

  /** Give a select its choices. An unchanged list keeps its options: they may be on show right now. */
  #fill(select, none, options, markInvalid = false) {
    const offered = { none, options };
    if (sameReading(this.#offered.get(select), offered)) return;
    this.#offered.set(select, offered);
    const keep = select.value;
    select.replaceChildren(el('option', { value: '' }, none));
    this.#group(select, options, markInvalid);
    if ([...select.options].some(o => o.value === keep && !o.disabled)) select.value = keep;
  }

  #group(select, options, markInvalid = false) {
    let group = null, name = null;
    for (const o of options) {
      if (o.group !== name) { name = o.group; group = el('optgroup', { label: name }); select.append(group); }
      const opt = el('option', { value: o.value }, markInvalid && !o.ok ? `${o.label} (unavailable: ${o.reason})` : o.label);
      if (markInvalid && !o.ok) opt.disabled = true;
      group.append(opt);
    }
  }

  #submit() {
    const state = this.#getState();
    const from = decodePortValue(this.#from.value), to = decodePortValue(this.#to.value);
    if (!from || !to) { this.#msg.textContent = 'Choose both an output and an input.'; return; }
    const check = canConnect(state, from, to, { dualMono: 'auto', replace: true });
    if (!check.ok) { this.#msg.textContent = check.message; return; }
    const cmd = { type: 'connect', from, to };
    if (check.dualMono) cmd.dualMono = true;
    if (check.replaces.length) cmd.replace = true;
    const result = this.#run(cmd, { label: 'Connect' });
    if (result?.ok === false) { this.#msg.textContent = result.error?.message ?? 'Could not connect.'; return; }
    this.#msg.textContent = 'Connected.';
    this.#announce(`Connected ${this.#from.selectedOptions[0]?.text ?? ''} to ${this.#to.selectedOptions[0]?.text ?? ''}`);
    this.#to.value = '';
  }

  #remove(id, button) {
    const rows = [...this.#tbody.querySelectorAll('tr[data-id]')];
    const at = rows.findIndex(r => r.dataset.id === id);
    const label = button.getAttribute('aria-label');
    const result = this.#run({ type: 'disconnect', id }, { label: 'Disconnect' });
    if (result?.ok === false) { this.#msg.textContent = result.error?.message ?? 'Could not disconnect.'; return; }
    this.#announce(label.replace(/^Disconnect /, 'Disconnected '));
    const next = this.#tbody.querySelectorAll('button[data-id]')[Math.min(at, this.#tbody.querySelectorAll('button[data-id]').length - 1)];
    (next ?? this.#from).focus();
  }
}
