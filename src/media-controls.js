// Shared attached-stem controls. The owner retains all audio; the view sends
// one revision-pinned command after a gesture, never a stream of PCM edits.
const percent = value => `${Math.round(value * 100)}%`;
const panText = value => value === 0 ? 'Center' : `${Math.round(Math.abs(value) * 100)}% ${value < 0 ? 'L' : 'R'}`;
const editKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Enter']);
const staleMessage = 'The mix changed while you were editing. Your unfinished stem edit was canceled; please try again.';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Native disabled controls lose focus while awaiting a commit. Return focus only
// when the user has not moved elsewhere and the same authority still owns it.
function retainFocus(control, canRestore) {
  const doc = control.ownerDocument;
  if (!doc || doc.activeElement !== control) return () => {};
  let abandoned = false;
  const abandon = () => { abandoned = true; };
  const onFocus = event => { if (event.target !== control) abandon(); };
  const onKey = event => { if (event.key === 'Tab' || event.key === 'Escape') abandon(); };
  doc.addEventListener('focusin', onFocus, true);
  doc.addEventListener('pointerdown', abandon, true);
  doc.addEventListener('keydown', onKey, true);
  doc.defaultView?.addEventListener('blur', abandon);
  return () => {
    doc.removeEventListener('focusin', onFocus, true);
    doc.removeEventListener('pointerdown', abandon, true);
    doc.removeEventListener('keydown', onKey, true);
    doc.defaultView?.removeEventListener('blur', abandon);
    if (!abandoned && canRestore() && control.isConnected && !control.disabled && doc.hasFocus() &&
        (doc.activeElement === doc.body || doc.activeElement === doc.documentElement)) {
      control.focus({preventScroll: true});
    }
  };
}

export class MediaControlsView {
  constructor(root, {read, dispatch}) {
    this.root = root;
    this.read = read;
    this.dispatch = dispatch;
    this.entries = [];
    this.rows = [];
    this.gestures = new Map();
    this.canceled = new WeakSet();
    this.pending = false;
    this.message = '';
    this.shape = '';
    const heading = element('h2', '', 'Attached stems');
    heading.id = 'media-controls-heading';
    this.name = element('p', 'media-controls-name');
    const description = element('p', 'media-controls-help',
      'Changes apply on release and stop playback at the start. Solo affects attached stems only.');
    description.id = 'media-controls-help';
    const header = element('div', 'media-controls-heading');
    header.append(heading, this.name, description);
    this.body = element('div', 'media-controls-body');
    this.status = element('p', 'media-controls-status');
    this.status.id = 'media-controls-status';
    this.status.setAttribute('role', 'status');
    root.setAttribute('aria-labelledby', heading.id);
    root.append(header, this.body, this.status);
    this.render();
  }

  sameContext(gesture, state) {
    return state.editable && state.media && gesture.revision === state.revision &&
      gesture.authority === state.authority && gesture.epoch === state.epoch;
  }

  begin(entry) {
    if (this.closed || this.pending || entry.retired) return false;
    const state = this.read();
    if (!state.editable || !state.media || !Number.isSafeInteger(state.revision)) return false;
    this.canceled.delete(entry);
    this.message = '';
    this.gestures.set(entry, {
      revision: state.revision, authority: state.authority, epoch: state.epoch,
      value: entry.current,
    });
    return true;
  }

  cancel(entry, message = staleMessage) {
    this.gestures.delete(entry);
    this.canceled.add(entry);
    this.message = message;
  }

  bind(entry) {
    const control = entry.control;
    control.addEventListener('pointerdown', () => this.begin(entry));
    control.addEventListener('pointercancel', () => {
      this.cancel(entry, 'Stem edit canceled.');
      this.render();
    });
    control.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.cancel(entry, 'Stem edit canceled.');
        this.render();
      } else if (editKeys.has(event.key) && !event.repeat) this.begin(entry);
    });
    control.addEventListener('blur', () => {
      // A held gesture can still emit input/change after focus moves. Only a
      // fresh pointerdown or editing key may clear its cancellation marker.
      if (this.gestures.has(entry)) this.cancel(entry, 'Stem edit canceled.');
      this.render();
    });
    if (entry.button) {
      control.addEventListener('click', () => {
        if (!this.canceled.has(entry) && !this.gestures.has(entry)) this.begin(entry);
        this.commit(entry);
      });
    } else {
      control.addEventListener('input', () => {
        if (!this.canceled.has(entry) && !this.gestures.has(entry)) this.begin(entry);
        if (this.gestures.has(entry)) this.readout(entry, Number(control.value));
        else this.render();
      });
      control.addEventListener('change', () => this.commit(entry));
    }
  }

  async commit(entry) {
    if (this.closed || this.pending || entry.retired) return;
    const gesture = this.gestures.get(entry);
    this.gestures.delete(entry);
    if (this.canceled.has(entry) || !gesture) {
      this.render();
      return;
    }
    if (!this.sameContext(gesture, this.read())) {
      this.cancel(entry);
      this.render();
      return;
    }
    const value = entry.button ? !gesture.value : Number(entry.control.value);
    if (!entry.button && (!Number.isFinite(value) || value < Number(entry.control.min) || value > Number(entry.control.max))) {
      this.cancel(entry, 'Choose a value within the stem control range.');
      this.render();
      return;
    }
    if (value === gesture.value) {
      this.render();
      return;
    }
    const command = entry.trackId === null
      ? {type: 'media.master.set', expectedRevision: gesture.revision, values: {gain: value}}
      : {type: 'media.track.set', expectedRevision: gesture.revision, id: entry.trackId, values: {[entry.field]: value}};
    for (const other of this.gestures.keys()) this.cancel(other);
    const restoreFocus = retainFocus(entry.control, () => {
      if (this.closed || entry.retired || this.root.hidden) return false;
      const state = this.read();
      return state.editable && state.media && gesture.authority === state.authority &&
        gesture.epoch === state.epoch;
    });
    this.pending = true;
    this.message = '';
    try {
      this.render();
      await this.dispatch(command);
    } catch (error) {
      this.message = error?.message || 'The stem edit could not be applied. Please try again.';
    } finally {
      this.pending = false;
      try { this.render(); } finally { restoreFocus(); }
    }
  }

  range(parent, id, field, trackId) {
    const label = element('label', 'field media-control-field');
    const caption = element('span');
    const title = element('span', '', trackId === null ? 'Media submix level' : field === 'gain' ? 'Gain' : 'Pan');
    const output = element('output', 'mono');
    output.id = id + '-value';
    const control = element('input');
    control.id = id;
    control.type = 'range';
    control.min = field === 'pan' ? '-1' : '0';
    control.max = '1';
    control.step = '0.01';
    control.setAttribute('aria-describedby', 'media-controls-help');
    control.dataset.mediaControl = field;
    label.htmlFor = id;
    caption.append(title, output);
    label.append(caption, control);
    parent.append(label);
    const entry = {control, output, field, trackId, button: false};
    this.entries.push(entry);
    this.bind(entry);
    return entry;
  }

  rebuild(media) {
    for (const entry of this.entries) {
      entry.retired = true;
      this.gestures.delete(entry);
    }
    this.entries = [];
    this.rows = [];
    const master = element('div', 'media-submix');
    this.master = this.range(master, 'media-master-gain', 'gain', null);
    master.append(element('p', '', 'All attached stems feed the main Master through this level.'));
    const list = element('div', 'media-stem-list');
    for (const [index, track] of media.tracks.entries()) {
      const row = element('section', 'media-stem');
      row.dataset.mediaTrack = track.id;
      const name = element('h3');
      name.id = `media-track-${index}-name`;
      row.setAttribute('aria-labelledby', name.id);
      row.append(name);
      const gain = this.range(row, `media-track-${index}-gain`, 'gain', track.id);
      const pan = this.range(row, `media-track-${index}-pan`, 'pan', track.id);
      const buttons = element('div', 'media-stem-buttons');
      const fields = {gain, pan};
      for (const field of ['mute', 'solo']) {
        const control = element('button', 'button', field === 'mute' ? 'Mute' : 'Solo');
        control.type = 'button';
        control.id = `media-track-${index}-${field}`;
        control.dataset.mediaControl = field;
        control.setAttribute('aria-describedby', 'media-controls-help');
        buttons.append(control);
        const entry = {control, field, trackId: track.id, button: true};
        this.entries.push(entry);
        this.bind(entry);
        fields[field] = entry;
      }
      row.append(buttons);
      list.append(row);
      this.rows.push({name, fields});
    }
    this.body.replaceChildren(master, list);
  }

  readout(entry, value) {
    if (entry.button) entry.control.setAttribute('aria-pressed', String(value));
    else {
      const text = entry.field === 'pan' ? panText(value) : percent(value);
      entry.output.textContent = text;
      entry.control.setAttribute('aria-valuetext', text);
    }
  }

  update(entry, value, name, enabled) {
    entry.current = value;
    entry.control.disabled = !enabled;
    entry.control.setAttribute('aria-label', name);
    if (!this.gestures.has(entry)) {
      if (!entry.button) entry.control.value = String(value);
      this.readout(entry, value);
    }
  }

  render() {
    if (this.closed) return;
    const state = this.read();
    for (const [entry, gesture] of this.gestures) {
      if (!this.sameContext(gesture, state)) this.cancel(entry);
    }
    this.root.hidden = !state.attached;
    this.body.hidden = !state.media;
    this.root.setAttribute('aria-busy', String(this.pending));
    this.name.textContent = state.media?.name ?? '';
    this.status.textContent = this.pending ? 'Applying stem settings…' : !state.media
      ? 'Stem controls are unavailable from this Bridge. Open the current Bridge version to edit the attached mix.'
      : !state.editable ? state.reason || 'Stem controls are unavailable until the Bridge owner reconnects.'
      : this.message || 'Original audio is preserved. Undo and save the complete bundle in Bridge.';
    if (!state.media) return;
    const shape = JSON.stringify(state.media.tracks.map(track => track.id));
    if (shape !== this.shape) {
      this.shape = shape;
      this.rebuild(state.media);
    }
    const enabled = state.editable && !this.pending;
    this.update(this.master, state.media.masterGain, 'Media submix level', enabled);
    for (const [index, track] of state.media.tracks.entries()) {
      const row = this.rows[index];
      row.name.textContent = track.name;
      for (const field of ['gain', 'pan', 'mute', 'solo']) {
        this.update(row.fields[field], track[field], `${track.name} ${field}`, enabled);
      }
    }
  }

  close() {
    this.closed = true;
    this.gestures.clear();
  }
}
