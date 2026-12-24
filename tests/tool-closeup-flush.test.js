// The piano roll / mixer page when it is closed, reconnected or restored: pending work is saved, an untouched
// detached copy never replaces the musician's own recovery, and the page says only what is true. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { ToolController } from '../src/core/tool-controller.js';
import { SessionClient } from '../src/core/session.js';
import { applyCommand, createProject } from '../src/core/project.js';

const source = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8');
const rename = name => ({ type: 'project.rename', name });
const settings = values => ({ type: 'settings.set', values });

// SnapshotStore validation, comparison and rotation run unchanged on this one-record transaction stand-in.
function storage() {
  // `hold` is a promise that keeps writes from completing, so a test can see who waits for them.
  const records = new Map(), state = { fail: false, writes: 0, hold: null };
  const db = { transaction() {
    let staged = null, aborted = false;
    const tx = { abort() { aborted = true; queueMicrotask(() => tx.onabort()); }, objectStore: () => ({
      get(key) {
        const request = {};
        queueMicrotask(async () => {
          await state.hold;
          request.result = structuredClone(records.get(key));
          request.onsuccess();
          if (aborted) return;
          if (staged && state.fail) { tx.error = new DOMException('fixture quota', 'QuotaExceededError'); tx.abort(); return; }
          if (staged) { records.set(staged.key, staged.value); state.writes++; }
          tx.oncomplete();
        });
        return request;
      },
      put(value, key) { staged = { key, value: structuredClone(value) }; }
    }) };
    return tx;
  } };
  return { db, state };
}
async function setup(t) {
  const connect = SessionClient.prototype.connect;
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  globalThis.location = { search: '' };
  const bridge = { project: applyCommand(createProject(), rename('Bridge take 1')), revision: 17 };
  SessionClient.prototype.connect = async function () {
    this.mode = 'connected';
    this.dispatchEvent(new CustomEvent('snapshot', { detail: { project: bridge.project, mediaAttached: false, revision: bridge.revision++ } }));
  };
  const { db, state } = storage();
  const tool = new ToolController('piano-roll');
  tool.store.database = async () => db;
  t.after(async () => { SessionClient.prototype.connect = connect; await tool.close(); delete globalThis.document; delete globalThis.location; });
  await tool.init();
  const said = [];
  tool.addEventListener('status', () => { if (said.at(-1) !== tool.statusText) said.push(tool.statusText); });
  const names = async () => { const saved = await tool.store.read(); return [saved.latest?.project.name ?? null, saved.previous?.project.name ?? null]; };
  return { tool, state, bridge, said, names };
}

test('connect and detach cycles without an edit never replace the standalone recovery', async t => {
  const { tool, state, bridge, said, names } = await setup(t);
  await tool.dispatch(rename('My standalone song'));
  await tool.checkpoint();
  for (const take of [2, 3, 4]) {
    await tool.connect();
    assert.deepEqual(await names(), ['My standalone song', null]);
    await tool.detach();
    assert.match(tool.statusText, /Previous standalone recovery is retained/);
    assert.equal(tool.untouchedCopy, true);
    bridge.project = applyCommand(bridge.project, rename(`Bridge take ${take}`));
  }
  assert.equal(state.writes, 1);
  const connecting = said.filter(text => text.startsWith('Connecting to Bridge'));
  assert.equal(connecting.length, 3);
  assert.match(connecting[0], /Local work has a recovery checkpoint/, 'the first connection did save');
  for (const text of connecting.slice(1)) assert.doesNotMatch(text, /has a recovery checkpoint/, 'nothing was saved this time');
  await tool.dispatch(rename('Edited copy'));
  assert.equal(tool.untouchedCopy, false);
  await tool.connect();
  assert.deepEqual(await names(), ['Edited copy', 'My standalone song'], 'an edited copy is still saved before connecting');
});

test('a copy that equals the saved work is not reported as unsaved after an unsaved one', async t => {
  const { tool, bridge } = await setup(t);
  await tool.dispatch(rename('My standalone song'));
  await tool.checkpoint();
  const mine = structuredClone(tool.project);
  await tool.connect();
  await tool.detach();
  assert.equal(tool.dirty, true);
  bridge.project = mine;
  await tool.connect();
  await tool.detach();
  assert.equal(tool.project.name, 'My standalone song');
  assert.equal(tool.dirty, false, 'the unload guard must not warn about saved work');
  assert.doesNotMatch(tool.saveStatus, /unsaved/i);
});

test('flushAutosave saves now, and only what autosave would save', async t => {
  const { tool, state, names } = await setup(t);
  await tool.flushAutosave();
  assert.equal(state.writes, 0, 'nothing pending');
  await tool.dispatch(rename('Pending edit'));
  assert.equal(tool.dirty, true);
  await tool.flushAutosave();
  assert.deepEqual(await names(), ['Pending edit', null]);
  assert.equal(tool.dirty, false);
  assert.equal(tool.saveTimer, null);
  await tool.connect();
  await tool.flushAutosave();
  await tool.detach();
  await tool.flushAutosave();
  assert.deepEqual(await names(), ['Pending edit', null], 'an untouched detached copy is not saved');
  assert.equal(tool.dirty, true, 'and still warns');
  await tool.dispatch(settings({ autosave: false }));
  await tool.dispatch(rename('Manual save only'));
  await tool.flushAutosave();
  assert.equal(state.writes, 1);
  assert.equal(tool.dirty, true);
});

test('flushAutosave during a connection waits for the save that connecting makes', async t => {
  const { tool, state, names } = await setup(t);
  await tool.dispatch(rename('Edited, then Connect'));
  let finishWrite;
  state.hold = new Promise(resolve => { finishWrite = resolve; });
  const connecting = tool.connect();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(tool.mode, 'connecting');
  let flushed = false;
  const flushing = tool.flushAutosave().then(() => { flushed = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(flushed, false, 'the write that connecting makes is still running');
  assert.equal(state.writes, 0);
  finishWrite();
  await flushing;
  assert.equal(state.writes, 1);
  assert.deepEqual(await names(), ['Edited, then Connect', null]);
  await connecting;
  assert.equal(tool.mode, 'connected');
});

// The page wiring itself, evaluated from the source file.
function wiring(controller, extra = {}) {
  const start = source.indexOf("window.addEventListener('dwb-flush'");
  assert.ok(start > 0, 'tools.js listens for dwb-flush');
  const window = new EventTarget(), context = { window, controller, clearInterval() {}, clearTimeout() {}, statsTimer: null, waveformTimer: null, mediaView: null, flushRanges() {}, commandChain: Promise.resolve(), errors: [], location: { reloads: 0, reload() { this.reloads++; } }, ...extra };
  context.run = async action => { try { return await action(); } catch (error) { context.errors.push(error.message); } };
  runInNewContext(source.slice(start), context);
  const flush = () => { const saves = []; window.dispatchEvent(new CustomEvent('dwb-flush', { detail: { waitUntil: save => saves.push(save) } })); return saves; };
  return { context, window, flush };
}

test('the tool page answers dwb-flush with its save, after pending edits have run', async t => {
  const { tool, names } = await setup(t);
  let ranges = 0;
  const page = wiring(tool, { flushRanges() { ranges++; page.context.commandChain = page.context.commandChain.then(() => tool.dispatch(rename('From a moving slider'))); } });
  const saves = page.flush();
  assert.equal(saves.length, 1);
  await saves[0];
  assert.equal(ranges, 1);
  assert.deepEqual(await names(), ['From a moving slider', null]);
});

test('the tool page leaves manual-save work alone and reports a failed save', async t => {
  const { tool, state } = await setup(t);
  const page = wiring(tool);
  await tool.dispatch(rename('Will not fit'));
  state.fail = true;
  await Promise.all(page.flush());
  assert.equal(tool.dirty, true);
  assert.match(page.context.errors[0], /storage is full/);
  state.fail = false;
  await tool.dispatch(settings({ autosave: false }));
  assert.deepEqual(page.flush(), []);
  assert.equal(state.writes, 0);
});

test('a page restored from the back/forward cache reloads, a normal one does not', async t => {
  const { tool } = await setup(t);
  const { window, context } = wiring(tool);
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
  assert.equal(context.location.reloads, 0);
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  assert.equal(context.location.reloads, 1);
});

test('the detach button does not talk over the retention warning', () => {
  const line = source.split('\n').find(text => text.startsWith("$('detach').addEventListener('click'"));
  const calls = [];
  const context = { $: () => ({ addEventListener: (_type, fn) => { context.click = fn; } }), run: (...args) => { calls.push(args); }, flushRanges() {}, commandChain: Promise.resolve(), controller: {} };
  runInNewContext(line, context);
  context.click();
  assert.equal(calls[0][1], undefined, 'no success text over the controller status');
});
