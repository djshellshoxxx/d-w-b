import { ProjectController } from './project-controller.js';
import { validateProject } from './project.js';
import { SessionHost, safeSession } from './session.js';

const emit = (target, type) => target.dispatchEvent(new Event(type));

export class BridgeController extends ProjectController {
  constructor(session = 'main') {
    const id = safeSession(session);
    super(`bridge:${id}`);
    this.session = id;
    this.mode = 'bridge';
  }
  async init() { await super.init(); await this.claim(); return this; }
  async handleAction(action, payload) {
    if (action === 'play') {
      if (this.getStats().state !== 'running') throw new Error('Press Play in the Bridge once to enable its audio output.');
      await this.play();
    } else if (action === 'pause') this.pause();
    else if (action === 'stop') this.stop();
    else if (action === 'panic') this.panic();
    else if (action === 'preview') {
      if (this.getStats().state !== 'running') throw new Error('Enable audio in the Bridge first.');
      if (!payload || !Number.isFinite(payload.pitch) || payload.pitch < 48 || payload.pitch > 84 || !Number.isFinite(payload.velocity) || payload.velocity < 0 || payload.velocity > 1 || !Number.isFinite(payload.duration) || payload.duration < 0.02 || payload.duration > 4) throw new Error('Invalid note preview.');
      await this.preview(payload.pitch, payload.velocity, payload.duration);
    } else throw new Error('Unknown session action.');
  }
  async claim() {
    if (this.host?.active) return true;
    const host = new SessionHost({
      session: this.session,
      getSnapshot: () => ({ project: this.project, revision: this.revision, stats: this.getStats() }),
      onCommand: command => this.dispatch(command),
      onAction: (action, payload) => this.handleAction(action, payload)
    });
    this.host = host;
    host.addEventListener('peers', () => emit(this, 'peers'));
    host.addEventListener('error', event => this.report(event.detail));
    try {
      this.writable = await host.start();
      if (!this.writable) this.report('Another Bridge controls this session. Close it, then choose Claim control here.');
      else {
        const stored = await this.store.read();
        if (stored.latest) {
          this.project = validateProject(stored.latest.project);
          this.engine.setProject(this.project);
          this.snapshots = stored;
        }
        this.report(this.snapshots.latest ? 'Bridge ready. Recovered project is stopped; press Play to resume.' : 'Bridge ready. Open a tool and choose Connect to Bridge.');
        host.publish();
      }
    } catch (error) {
      if (host.active) this.report(`Bridge ready; browser recovery is unavailable: ${error.message}`);
      else { this.writable = false; this.report(error.message); }
    }
    emit(this, 'change');
    return this.writable;
  }
  close() { this.host?.close(); super.close(); }
}
