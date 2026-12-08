import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolController } from '../src/core/tool-controller.js';
import { SessionClient } from '../src/core/session.js';

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
class Param {
  value = 0;
  cancelScheduledValues() {}
  setValueAtTime(v) { this.value = v; }
  setTargetAtTime(v) { this.value = v; }
  linearRampToValueAtTime(v) { this.value = v; }
  exponentialRampToValueAtTime(v) { this.value = v; }
}
class AudioNode extends EventTarget {
  gain = new Param(); pan = new Param(); frequency = new Param(); Q = new Param();
  connect(node) { return node; }
  disconnect() {}
  getFloatTimeDomainData(data) { data.fill(0); }
  start() {}
  stop() {}
}
class Context extends EventTarget {
  static all = []; static next = {};
  constructor() { super(); this.config = Context.next; Context.next = {}; Context.all.push(this); }
  currentTime = 1; sampleRate = 48000; destination = new AudioNode(); state = 'running';
  createGain() { return new AudioNode(); }
  createStereoPanner() { return new AudioNode(); }
  createAnalyser() { return new AudioNode(); }
  createOscillator() { return new AudioNode(); }
  createBiquadFilter() { return new AudioNode(); }
  createBufferSource() { return new AudioNode(); }
  createBuffer(channels,length,sampleRate) { const data = Array.from({length:channels},()=>new Float32Array(length)); return {numberOfChannels:channels,length,sampleRate,getChannelData:i=>data[i]}; }
  async close() {
    if (this.config.gate) await this.config.gate.promise;
    if (this.config.failClose) throw Error('injected close failure');
    this.state = 'closed'; this.dispatchEvent(new Event('statechange'));
  }
}
function setup(t, config = {}, failHandshake = false) {
  const old = SessionClient.prototype.connect;
  SessionClient.prototype.connect = async function () {
    if (failHandshake) throw Error('injected handshake failure');
    this.mode = 'connected';
  };
  Context.all = []; Context.next = config;
  globalThis.AudioContext = Context;
  globalThis.document = new EventTarget(); globalThis.location = { search: '' };
  const c = new ToolController('mixer'); c.engine.setProject(c.project);
  c.checkpoint = async () => {};
  c.queueSave = () => {};
  const engines = [c.engine];
  t.after(async () => {
    SessionClient.prototype.connect = old;
    for (const ctx of Context.all) { ctx.config.gate?.resolve(); ctx.config.failClose = false; }
    for (const e of new Set([...engines, c.engine])) { clearInterval(e._timer); try { await e.close(); } catch {} }
    c.client?.close(); document.removeEventListener('visibilitychange', c.onVisibility);
    delete globalThis.AudioContext; delete globalThis.document; delete globalThis.location;
  });
  return c;
}
test('failed local context closure blocks detach and preserves project and engine identity', async t => {
  const c = setup(t,{failClose:true});
  await c.play(); const engine = c.engine, snapshot = structuredClone(c.project), context = engine.context;
  await assert.rejects(c.connect(), /injected close failure/);
  assert.equal(c.mode, 'disconnected');
  assert.equal(context.state, 'running');
  await assert.rejects(c.detach(), /audio cleanup did not complete/);
  assert.equal(c.engine, engine); assert.deepEqual(c.project, snapshot);
  await assert.rejects(c.play(), /reconnect or detach/i);
  assert.equal(Context.all.length, 1);
});
test('completed local closure permits normal detach and explicit standalone playback', async t => {
  const c = setup(t); await c.play(); const prior = c.engine, context = prior.context;
  await c.connect(); assert.equal(context.state, 'closed');
  await c.detach(); assert.notEqual(c.engine, prior); assert.equal(c.mode,'standalone');
  await c.play(); assert.equal(Context.all.length,2); assert.equal(c.engine.playing,true);
});
test('failed Bridge handshake after completed local closure permits stopped detach', async t => {
  const c = setup(t,{},true); await c.play(); const prior = c.engine, snapshot = structuredClone(c.project);
  await assert.rejects(c.connect(), /injected handshake failure/);
  assert.equal(c.mode,'disconnected'); await c.detach();
  assert.notEqual(c.engine,prior); assert.deepEqual(c.project,snapshot); assert.equal(c.engine.playing,false);
});
test('pending local closure cannot be bypassed by detach', async t => {
  const gate = deferred(), c = setup(t,{gate}); await c.play(); const prior = c.engine;
  const connecting = c.connect(); await new Promise(r => setImmediate(r));
  await assert.rejects(c.detach(), /connection attempt/); assert.equal(c.engine,prior);
  gate.resolve(); await connecting; await c.detach(); assert.notEqual(c.engine,prior);
});

test('tool close returns one observable cleanup promise during pending audio retirement', async t => {
  const gate = deferred(), c = setup(t, { gate });
  await c.play();
  const context = c.engine.context;
  let reentered;
  c.addEventListener('status', () => { if (!reentered) reentered = c.close(); });
  const closing = c.close();
  assert.ok(closing instanceof Promise);
  assert.equal(reentered, closing);
  assert.equal(c.close(), closing);
  assert.equal(c.writable, false);
  assert.equal(context.state, 'running');
  gate.resolve();
  await closing;
  assert.equal(context.state, 'closed');
});

test('tool close reports audio retirement failure to awaiting callers', async t => {
  const c = setup(t, { failClose: true });
  await c.play();
  const closing = c.close();
  assert.ok(closing instanceof Promise);
  await assert.rejects(closing, /injected close failure/);
  assert.equal(c.close(), closing);
  assert.match(c.statusText, /Audio cleanup failed/);
});
