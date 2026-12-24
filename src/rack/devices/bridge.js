// BR-01 Bridge (2U master controller, after MOTU MIDI Timepiece AV / Alesis ADAT XT): amber VFD with
// bar.beat.tick, tempo, signature, project name, save and session state; transport keys (Play, Pause, Stop,
// Loop, Click, Panic); tempo data encoder; master level; project keys (New, Open, Save, Undo, Redo,
// Checkpoints, Attach mix, Export); twelve session LEDs (lit only for a peer whose handshake completed);
// phones jack + level on the front (no feed yet, so the level knob is disabled). Keys emit actions, the app implements them. Params: tempo, level,
// hp-level. Telemetry: see live-contract `bridge`. Missing readings show an em dash. MIT licence.
import {
  panel, wireLifecycle, makeAction, ensureDeviceStyles, ledRow, h, tintPanel, sectionItems, stateKey, button, keyGlyph, setKeyDisabled,
  decorateKnob, scaleMarks, segment, legend
} from './draw/parts.js';
import { formatBbt, formatClock, formatBpm } from './draw/format.js';
import { EM_DASH } from './draw/scene.js';

/** Kind id. */
export const KIND = 'bridge';
/** Actions emitted (value 1 on press). */
export const ACTIONS = Object.freeze(['play', 'pause', 'stop', 'loop', 'click', 'panic', 'time-sig-down', 'time-sig-up', 'new', 'open-project', 'save', 'undo', 'redo', 'checkpoints', 'attach-mix', 'export']);
/** Actions that need the release event too (none: every Bridge key acts on press). */
export const HOLD_ACTIONS = Object.freeze([]);
/** Descriptor parameters reachable on the front. */
export const PARAMS = Object.freeze(['tempo', 'level', 'hp-level']);

const SAVE_TEXT = { saved: 'SAVED', saving: 'SAVING', unsaved: 'UNSAVED', error: 'SAVE ERROR', recovering: 'RECOVERING' };

/**
 * Everything the VFD shows, from real telemetry; every missing reading is an em dash.
 * @param {object|null} t sanitised bridge telemetry
 * @returns {{bbt:string,elapsed:string,bpm:string,sig:string,project:string,save:string,saveState:string,session:string,sessionState:string,mix:string,linked:string}}
 */
export function displayModel(t) {
  const bpm = typeof t?.bpm === 'number' ? t.bpm : undefined;
  const per = typeof t?.beatsPerBar === 'number' ? t.beatsPerBar : undefined;
  const elapsedSec = typeof t?.position === 'number' && bpm ? t.position * 60 / bpm : undefined;
  const peers = Array.isArray(t?.peers) ? t.peers : undefined;
  const linked = peers ? `${peers.filter(p => p.connected).length}/${peers.length}` : EM_DASH;
  let session = EM_DASH, sessionState = 'off';
  if (t?.link === 'standalone') session = 'STANDALONE';
  else if (t?.link === 'connecting') { session = 'CONNECTING'; sessionState = 'warn'; }
  else if (t?.link === 'disconnected') session = 'DISCONNECTED';
  else if (t?.owner === false) { session = 'PEER, READ-ONLY'; sessionState = 'warn'; }
  else if (t?.owner === true && (t.link === undefined || t.link === 'connected')) { session = 'OWNER'; sessionState = 'on'; }
  else if (t?.link === 'connected') { session = 'CONNECTED'; sessionState = 'on'; }
  return {
    bbt: formatBbt(t?.position, per ?? 4), elapsed: elapsedSec === undefined ? EM_DASH : formatClock(elapsedSec, EM_DASH).slice(3),
    bpm: bpm === undefined ? EM_DASH : formatBpm(bpm), sig: per === undefined ? EM_DASH : `${per}/4`,
    project: t?.projectName ? t.projectName : EM_DASH, save: t?.saveStatus ? SAVE_TEXT[t.saveStatus] : EM_DASH,
    saveState: t?.saveStatus === 'saved' ? 'on' : t?.saveStatus === 'error' ? 'bad' : t?.saveStatus ? 'warn' : 'off',
    session, sessionState, mix: t?.attachedMix ? t.attachedMix : EM_DASH, linked
  };
}

/**
 * Panel spec (pure). Keys that carry state are composite (built in `front`), reserved here by spacers.
 * @param {object} device
 * @param {object} descriptor
 * @returns {object}
 */
export function spec(device, descriptor) {
  const v = id => device.params?.[id];
  return {
    units: descriptor.units, name: device.name ?? descriptor.name, model: descriptor.model, deviceId: device.id,
    theme: { finish: 'black', accent: '#ffb000', legend: '#ffb000' },
    sections: [
      { caption: 'Time', grow: 2, items: [{ type: 'screen', id: 'display', w: 184, h: 62, kind: 'vfd', tint: 'amber', label: 'Bridge display' }] },
      { caption: 'Transport', items: [{ type: 'spacer', w: 44, h: 28 }] },
      { caption: 'Tempo', items: [
        { type: 'knob', param: 'tempo', label: 'Tempo', style: 'encoder', size: 22, min: descriptor.params.tempo.min, max: descriptor.params.tempo.max, step: 1, initial: descriptor.params.tempo.initial, unit: ' BPM', value: v('tempo') }] },
      { caption: 'Output', items: [
        { type: 'knob', param: 'level', label: 'Master', style: 'skirt', size: 16, cap: 'silver', min: 0, max: 1, step: 0.01, initial: descriptor.params.level.initial, value: v('level') },
        { type: 'knob', param: 'hp-level', label: 'Level', disabled: 'The Bridge has no headphone feed yet', size: 10, cap: 'silver', min: 0, max: 1, step: 0.01, initial: descriptor.params['hp-level'].initial, value: v('hp-level') },
        { type: 'jack', param: 'headphone', portType: 'audio', dir: 'out', shape: 'trs', label: 'Phones', title: 'No feed: nothing is sent to this output' }] },
      { caption: 'Project', items: [{ type: 'spacer', w: 80, h: 40 }] }
    ]
  };
}

const keyGrid = (cols, cells) => h('div', { class: 'dwb-dev-keygrid', style: { '--cols': cols } }, ...cells);

/**
 * Build the BR-01 front.
 * @param {{device:object,descriptor:object,live?:object,action?:Function}} ctx
 * @returns {HTMLElement}
 */
export function front(ctx) {
  ensureDeviceStyles();
  const { device, descriptor } = ctx;
  const el = panel(spec(device, descriptor));
  tintPanel(el, { top: '#34363b', bottom: '#17181b', ear: '#4a4d52', ear2: '#222428' });
  makeAction(ctx, () => el);

  // --- display
  const seg = segment({ digits: 6, color: 'amber', text: '---.-.--', label: 'Bar, beat, tick' });
  seg.el.style.width = 'calc(58 * var(--mm))';
  const row = (cls, ...kids) => h('div', { class: `dwb-dev-vfdrow ${cls ?? ''}`.trim() }, ...kids);
  const rowOf = (attrs, ...kids) => h('div', { class: 'dwb-dev-vfdrow', ...attrs }, ...kids);
  const sp = (key, text = '') => h('span', { 'data-k': key, text });
  const refs = { elapsed: sp('elapsed'), bpm: sp('bpm'), sig: sp('sig'), project: sp('project'), save: sp('save'), session: sp('session'), mix: sp('mix'), linked: sp('linked') };
  refs.project.classList.add('name');
  const field = (label, ref, attrs = {}) => h('span', attrs, h('span', { class: 'dim', text: `${label} ` }), ref);
  const grid = h('div', { class: 'dwb-dev-vfdgrid', style: { 'grid-template-columns': '1fr' } },
    seg.el,
    rowOf({ 'data-split': '1' }, field('ELAPSED', refs.elapsed, { 'data-wide': '1' }), field('TEMPO', refs.bpm), field('SIG', refs.sig)),
    rowOf({ 'data-split': '1', 'data-rule': '1' }, refs.project, refs.save),
    rowOf({ 'data-split': '1' }, h('span', {}, refs.session), h('span', {}, h('span', { class: 'dim', text: 'LINKS ' }), refs.linked, h('span', { 'data-wide': '1' }, h('span', { class: 'dim', text: '  MIX ' }), refs.mix))));
  el.dwb.byId.get('display').mount(grid);

  // --- transport
  const play = stateKey({ label: 'Play', action: 'play', glyph: 'play', lamp: 'green', key: 'grey', w: 11, h: 7 });
  const pause = stateKey({ label: 'Pause', action: 'pause', glyph: 'pause', lamp: 'amber', key: 'grey', w: 11, h: 7 });
  const stop = stateKey({ label: 'Stop', action: 'stop', glyph: 'stop', lamp: 'red', key: 'grey', w: 11, h: 7 });
  const loop = button({ action: 'loop', label: 'Loop', mode: 'toggle', led: 'amber', key: 'grey', w: 11, h: 7 });
  const click = button({ action: 'click', label: 'Click', mode: 'toggle', led: 'amber', key: 'grey', w: 11, h: 7 });
  const panic = stateKey({ label: 'Panic', action: 'panic', glyph: 'panic', key: 'red', w: 11, h: 7 });
  keyGlyph(loop, 'loop'); keyGlyph(click, 'click');
  loop.control.querySelector('.dwb-btn__text')?.remove(); click.control.querySelector('.dwb-btn__text')?.remove();
  for (const b of [loop, click]) { const cell = b.el; const lbl = cell.querySelector('.dwb-legend'); if (!lbl) cell.append(legend(b.control.getAttribute('aria-label'))); }
  sectionItems(el, 1).replaceChildren(keyGrid(3, [play.el, pause.el, stop.el, loop.el, click.el, panic.el]));

  // --- project keys
  const mk = (label, action, glyph, extra = {}) => { const k = stateKey({ label, action, glyph, lamp: extra.lamp, w: 10, h: 6.5 }); return k; };
  const nw = mk('New', 'new'), open = mk('Open', 'open-project'), save = mk('Save', 'save', null, { lamp: 'amber' }), undo = mk('Undo', 'undo', 'undo'), redo = mk('Redo', 'redo', 'redo');
  const chk = mk('Chkpt', 'checkpoints'), attach = mk('Attach', 'attach-mix', null, { lamp: 'green' }), exp = mk('Export', 'export');
  const projectKeys = keyGrid(4, [nw, open, save, undo, redo, chk, attach, exp].map(k => k.el));

  // --- sig keys next to the encoder
  const sigDown = button({ action: 'time-sig-down', label: 'Time signature down', key: 'black', w: 8, h: 5.5, legend: 'cap' });
  const sigUp = button({ action: 'time-sig-up', label: 'Time signature up', key: 'black', w: 8, h: 5.5, legend: 'cap' });
  sigUp.control.querySelector('.dwb-btn__text').textContent = '+'; sigDown.control.querySelector('.dwb-btn__text').textContent = '\u2212';
  sectionItems(el, 2).append(h('div', { class: 'dwb-dev-stack' }, h('span', { class: 'dwb-dev-engrave', 'aria-hidden': 'true', text: 'SIG' }), h('div', { class: 'dwb-dev-row', style: { 'flex-wrap': 'nowrap', gap: 'calc(3 * var(--mm))' } }, sigDown.el, sigUp.el)));

  // --- session LEDs
  const outputBox = sectionItems(el, 3);
  const [masterCell, phonesKnob, phonesJack] = [...outputBox.children];
  outputBox.replaceChildren(h('div', { class: 'dwb-dev-stack' }, masterCell, h('div', { class: 'dwb-dev-row', style: { 'align-items': 'flex-end', 'flex-wrap': 'nowrap' } }, phonesKnob, phonesJack)));
  const links = ledRow(12, { color: 'green', size: 2.6, columns: 6, names: Array.from({ length: 12 }, (_, i) => `Session link ${i + 1}`) });
  sectionItems(el, 4).replaceChildren(h('div', { class: 'dwb-dev-stack' }, projectKeys, h('div', { class: 'dwb-dev-inset' }, links.el)));

  // --- decorations
  decorateKnob(el.dwb.controls.get('level'), scaleMarks(10, 2));
  decorateKnob(el.dwb.controls.get('hp-level'), scaleMarks(10, 5), { size: 's' });

  const paint = (dev, t) => {
    const d = displayModel(t);
    seg.set(d.bbt);
    refs.elapsed.textContent = d.elapsed; refs.bpm.textContent = d.bpm; refs.sig.textContent = d.sig; refs.project.textContent = d.project;
    refs.save.textContent = d.save; refs.save.className = d.saveState === 'on' ? '' : d.saveState === 'bad' ? 'bad' : d.saveState === 'warn' ? 'warn' : 'dim';
    refs.session.textContent = d.session; refs.session.className = d.sessionState === 'on' ? '' : d.sessionState === 'warn' ? 'warn' : 'dim';
    refs.linked.textContent = d.linked; refs.mix.textContent = d.mix;
    play.setLamp(t?.playing === true);
    pause.setLamp(t?.paused === true);
    stop.setLamp(t !== null && t?.playing === false && t?.paused !== true);
    if (typeof t?.loop === 'boolean') loop.set(t.loop);
    if (typeof t?.click === 'boolean') click.set(t.click);
    // Availability is reported by the authoritative session, including recovery,
    // file replacement and per-action pending state. Attached media supports Loop.
    const guard = (key, capability, label) => {
      const allowed = t?.owner === true && t?.[capability] === true;
      setKeyDisabled(key, !allowed, allowed ? undefined : `${label} is unavailable until the Bridge owner is ready.`);
    };
    guard(play.btn, 'canPlay', 'Play');
    for (const key of [pause.btn, stop.btn, panic.btn]) guard(key, 'canCancel', 'Stop');
    guard(loop, 'canLoop', 'Loop');
    for (const key of [click, sigDown, sigUp, nw.btn, open.btn]) guard(key, 'canEdit', 'Project editing');
    guard(save.btn, 'canSave', 'Project-only save');
    guard(attach.btn, 'canAttachMix', 'Attach mix');
    guard(exp.btn, 'canExportWav', 'WAV export');
    undo.setLamp(false);
    setKeyDisabled(undo.btn, t?.canUndo === false, t?.canUndo === false ? 'Nothing to undo' : undefined);
    setKeyDisabled(redo.btn, t?.canRedo === false, t?.canRedo === false ? 'Nothing to redo' : undefined);
    save.setLamp(t?.saveStatus === 'unsaved' || t?.saveStatus === 'saving');
    attach.setLamp(!!t?.attachedMix);
    const peers = t?.peers;
    for (let i = 0; i < 12; i++) links.set(i, peers?.[i]?.connected === true, peers?.[i] ? `${peers[i].name}: ${peers[i].connected ? 'connected' : 'not connected'}` : 'No peer');
    if (typeof t?.master === 'number') { /* master level is a rack param (level); the app mirrors it, nothing to paint */ }
  };
  wireLifecycle(el, device, KIND, paint);
  el.dwbUpdate(device, ctx.live);
  return el;
}
