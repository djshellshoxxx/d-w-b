/** The Bridge lamp represents an acknowledged session link, never an open URL. */
export function featureConnection(kind, entries, ownerOnline) {
  if (!ownerOnline) return { state: 'disconnected', powered: false, count: 0 };
  const matches = entries.filter(peer => peer.kind === kind);
  const connected = matches.filter(peer => peer.state === 'connected');
  if (connected.length) return { state: 'connected', powered: true, count: connected.length };
  const state = matches.some(peer => peer.state === 'connecting') ? 'connecting'
    : matches.some(peer => peer.state === 'stale') ? 'stale' : 'disconnected';
  return { state, powered: false, count: 0 };
}

const svgElement = name => document.createElementNS('http://www.w3.org/2000/svg', name);

export class BridgeRackView {
  constructor(container) {
    this.container = container;
    this.svg = container?.querySelector('#bridge-cables');
    this.cables = new Map();
    this.frame = null;
    if (!this.svg) return;
    for (const source of container.querySelectorAll('[data-bridge-port]')) {
      const kind = source.dataset.bridgePort;
      const destination = [...container.querySelectorAll('[data-device-port]')].find(port => port.dataset.devicePort === kind);
      if (!destination) continue;
      const group = svgElement('g');
      group.dataset.module = kind;
      group.classList.add('session-cable');
      group.dataset.power = 'off';
      const paths = ['shadow', 'body', 'highlight'].map(layer => {
        const path = svgElement('path');
        path.setAttribute('class', `cable-${layer}`);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke-linecap', 'round');
        group.append(path);
        return path;
      });
      this.svg.append(group);
      this.cables.set(kind, { source, destination, group, paths });
    }
    this.resize = () => this.scheduleDraw();
    window.addEventListener('resize', this.resize);
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(this.resize);
      this.observer.observe(container);
      for (const cable of this.cables.values()) this.observer.observe(cable.destination);
    }
    document.fonts?.ready.then(() => this.scheduleDraw());
    this.scheduleDraw();
  }

  scheduleDraw() {
    if (!this.svg || this.closed || this.frame !== null) return;
    this.frame = requestAnimationFrame(() => { this.frame = null; this.draw(); });
  }

  draw() {
    const bounds = this.container.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    this.svg.setAttribute('viewBox', `0 0 ${bounds.width} ${bounds.height}`);
    this.svg.setAttribute('width', bounds.width);
    this.svg.setAttribute('height', bounds.height);
    for (const cable of this.cables.values()) {
      const from = cable.source.getBoundingClientRect(), to = cable.destination.getBoundingClientRect();
      const x1 = from.left + from.width / 2 - bounds.left, y1 = from.top + from.height / 2 - bounds.top;
      const x2 = to.left + to.width / 2 - bounds.left, y2 = to.top + to.height / 2 - bounds.top;
      const bend = Math.max(28, Math.abs(y2 - y1) * 0.5);
      const path = `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
      for (const segment of cable.paths) segment.setAttribute('d', path);
    }
  }

  render({ entries = [], ownerOnline = false, project, stats = {}, midiRate = 0 }) {
    if (!this.container) return;
    this.container.dataset.owner = ownerOnline ? 'online' : 'offline';
    for (const [kind, cable] of this.cables) {
      const state = featureConnection(kind, entries, ownerOnline);
      cable.group.dataset.power = state.powered ? 'on' : 'off';
      cable.source.dataset.power = state.powered ? 'on' : 'off';
      cable.destination.dataset.power = state.powered ? 'on' : 'off';
      const device = cable.destination.closest('.module-row');
      if (!device) continue;
      device.dataset.power = state.powered ? 'on' : 'off';
      device.dataset.link = state.state;
      const peak = kind === 'piano-roll' ? stats.trackPeaks?.keys : stats.peak;
      const readings = {
        bpm: state.powered ? String(project.transport.bpm) : '—',
        status: state.powered ? stats.state === 'suspended' ? 'SUSPENDED' : stats.playing ? 'PLAYING' : 'READY' : 'OFFLINE',
        notes: state.powered ? String(project.notes.length) : '—',
        channels: state.powered ? String(project.tracks.length) : '—',
        midi: state.powered ? String(midiRate) : '—',
        peak: state.powered && Number.isFinite(peak) ? peak > 0.000001 ? `${(20 * Math.log10(peak)).toFixed(1)} dB` : '−∞ dB' : '—',
        gain: state.powered ? `${Math.round(project.master.gain * 100)}%` : '—',
      };
      for (const display of device.querySelectorAll('[data-stat]')) {
        const next = readings[display.dataset.stat];
        if (next !== undefined && display.textContent !== next) display.textContent = next;
      }
      for (const meter of device.querySelectorAll('meter[data-live-meter]')) {
        const reading = meter.dataset.liveMeter === 'master' ? stats.peak : stats.trackPeaks?.[meter.dataset.liveMeter];
        meter.value = state.powered && Number.isFinite(reading) ? Math.min(1, Math.max(0, reading)) : 0;
      }
      const preview = device.querySelector('[data-note-preview]');
      if (preview) this.renderNotePreview(preview, state.powered, project, stats);
    }
  }

  /** A dark device must not retain an apparently live pattern or playhead. */
  renderNotePreview(preview, powered, project, stats) {
    const shapes = preview.querySelector('[data-note-shapes]');
    const playhead = preview.querySelector('[data-note-playhead]');
    if (!powered) {
      if (this.previewNotes !== null) shapes.replaceChildren();
      this.previewNotes = null;
      playhead.style.display = 'none';
      preview.setAttribute('aria-label', 'Note pattern unavailable: tool disconnected');
      return;
    }
    preview.setAttribute('aria-label', 'Current eight-beat note pattern');
    if (this.previewNotes !== project.notes) {
      this.previewNotes = project.notes;
      const upper = Math.max(60, ...project.notes.map(note => note.pitch)) + 1;
      const lower = Math.min(60, ...project.notes.map(note => note.pitch)) - 1;
      const span = Math.max(12, upper - lower);
      const notes = project.notes.map(note => {
        const rect = svgElement('rect');
        rect.setAttribute('x', note.beat * 30);
        rect.setAttribute('y', 4 + (upper - note.pitch) / span * 54);
        rect.setAttribute('width', Math.min(note.duration, 8 - note.beat) * 30);
        rect.setAttribute('height', 3.5);
        rect.setAttribute('opacity', 0.4 + note.velocity * 0.6);
        return rect;
      });
      shapes.replaceChildren(...notes);
    }
    const active = Boolean(stats.playing) && stats.state !== 'suspended';
    playhead.style.display = active ? '' : 'none';
    playhead.setAttribute('transform', `translate(${Math.min(8, Math.max(0, stats.beat || 0)) * 30} 0)`);
  }

  close() {
    this.closed = true;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.observer?.disconnect();
    if (this.resize) window.removeEventListener('resize', this.resize);
  }
}
