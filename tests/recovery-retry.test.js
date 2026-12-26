// A transient storage failure pauses local recovery until the next edit, never for the rest of the page.
// Also the two questions about unsaved work: leaving asks only for work that is in neither browser recovery nor a
// file, replacing asks for everything that is not in a file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, useFakeStorage, wavFile, quota, pause, until, fire } from './recovery-page-rig.js';
import { EditorRecoveryStore } from '../src/core/editor-recovery.js';
import { MediaRecoveryStore } from '../src/core/media-recovery.js';
import { ArrangementRecoveryStore } from '../src/core/arranger-recovery.js';
import { RecorderRecoveryStore } from '../src/core/recorder-recovery.js';
import { RecorderDraftStore } from '../src/core/recorder-draft.js';
import { RecorderTake } from '../src/core/recorder-take.js';
import { MediaRecoveryError } from '../src/core/snapshot-recovery.js';

// The pages wait 180 ms after an edit; run that ten times faster.
const quick = { setTimeout: (run, ms) => setTimeout(run, ms / 10) };
const noDrag = { bindKnobDrag() {}, createDial: () => ({ dial: {} }) };
/** Collects the files a page downloads. */
const downloads = files => ({ URL: class extends URL { static createObjectURL(blob) { files.push(blob); return 'blob:saved'; } static revokeObjectURL() {} } });
async function pick(page, id, file) { page.$(id).files = [file]; await fire(page.$(id), 'change'); }
/** Answers and counts the page's own questions; pass it to a page as an override. */
function questions(answer = false) {
  const asked = { count: 0, answer, confirm: () => { asked.count++; return asked.answer; } };
  return asked;
}
const TOOLS = [{
  name: 'editor', status: 'editor-recovery-state', Store: EditorRecoveryStore,
  ready: /recovery (ready|restored)\./, saved: /^Local editor recovery saved\.$/,
  file: { id: 'editor-file', name: 'Song.daewaeb-edit', save: 'editor-save-project' }, history: 'editor-',
  open: overrides => openPage('audio-editor.js', { overrides }),
  async load(page) { await fire(page.$('editor-file'), 'change', { target: { files: [await wavFile()], value: '' } }); },
  // Each edit is one more trim, so the frame count names the latest state.
  async edit(page, n) { page.$('editor-start').value = '0'; page.$('editor-end').value = String(8000 - n * 100); await fire(page.$('editor-trim'), 'click'); },
  shows: (page, n) => assert.match(page.text('editor-info'), new RegExp(` ${8000 - n * 100} frames`))
}, {
  name: 'media mixer', status: 'media-recovery-state', Store: MediaRecoveryStore,
  ready: /recovery (ready|restored)\./, saved: /^Local media recovery saved\.$/,
  file: { id: 'media-open', name: 'Song.daewaeb-mix', save: 'media-save' }, history: 'media-', tracks: 'media-tracks',
  open: overrides => openPage('mixer-media.js', { overrides: { ...noDrag, ...overrides } }),
  async load(page) { page.$('media-import').files = [await wavFile()]; await fire(page.$('media-import'), 'change'); },
  async edit(page, n) { page.$('media-name').value = 'Mix ' + n; await fire(page.$('media-name'), 'change'); },
  shows: (page, n) => assert.equal(page.$('media-name').value, 'Mix ' + n)
}, {
  name: 'arranger', status: 'arr-recovery', Store: ArrangementRecoveryStore,
  ready: /No local arrangement saved yet\.|Recovered local arrangement\./, saved: /^Local recovery saved\./,
  file: { id: 'arr-open', name: 'Song.daewaeb-arrangement', save: 'arr-save' }, history: 'arr-', tracks: 'arr-lanes',
  async open(overrides) { const page = await openPage('arranger.js', { overrides }); page.$('arr-view').value = 'fit'; return page; },
  async load(page) { page.$('arr-import').files = [await wavFile()]; await fire(page.$('arr-import'), 'change'); },
  async edit(page, n) { page.$('arr-start-0').value = String(n * 100); await fire(page.$('arr-start-0'), 'change'); },
  shows: (page, n) => assert.equal(page.$('arr-start-0').value, String(n * 100))
}];

for (const tool of TOOLS) {
  const says = (page, pattern) => until(() => pattern.test(page.text(tool.status)), () => `${pattern} (now: ${page.text(tool.status)})`);
  const open = async overrides => { const page = await tool.open({ ...quick, ...overrides }); await says(page, tool.ready); return page; };
  const loaded = async overrides => { const page = await open(overrides); await tool.load(page); await says(page, tool.saved); return page; };

  test(`${tool.name}: one quota failure is not retried by itself, the next edit saves and the page says so`, async t => {
    const storage = useFakeStorage(t), page = await loaded();
    storage.failPut = quota();
    await tool.edit(page, 1);
    await says(page, /storage is full\. The next edit will try again\./);
    // The failed write must not loop: a second injected failure stays unused until there is a new edit.
    storage.failPut = quota();
    await pause(120);
    assert.ok(storage.failPut, 'no write without a new edit');
    storage.failPut = null;
    assert.equal(await page.guarded(), true, 'unsaved work keeps the leave prompt');
    await tool.edit(page, 2);
    await says(page, tool.saved);
    tool.shows(await open(), 2);
  });

  test(`${tool.name}: an edit made while a save is failing is saved by the next attempt`, async t => {
    const storage = useFakeStorage(t);
    let armed = false, attempts = 0;
    const page = await loaded({ [tool.Store.name]: class extends tool.Store {
      async save(...args) {
        attempts++;
        const write = super.save(...args);
        if (!armed) return write;
        armed = false; storage.failPut = quota();
        write.catch(() => {});
        // By now the page knows that this save is running, so the edit cannot start one of its own.
        await pause(1);
        await tool.edit(page, 2);
        return write;
      }
    } });
    armed = true; attempts = 0;
    await tool.edit(page, 1);
    await until(() => attempts === 2, 'a second attempt', 3000);
    await says(page, tool.saved);
    assert.equal(storage.failPut, null, 'the first attempt failed');
    assert.equal(await page.guarded(), false);
    tool.shows(await open(), 2);
  });

  for (const code of ['storage-failed', 'storage-blocked', 'storage-denied', 'conflict', 'invalid-record', undefined]) {
    const transient = /^storage-(failed|blocked)$/.test(code);
    test(`${tool.name}: ${code ?? 'an unknown error'} ${transient ? 'is tried again with the next edit' : 'stays terminal'}`, async t => {
      useFakeStorage(t);
      let saves = 0, fail = false;
      const page = await loaded({ [tool.Store.name]: class extends tool.Store {
        async save(...args) {
          saves++;
          if (fail) { fail = false; throw code ? new MediaRecoveryError('Injected failure.', code) : new Error('Injected failure.'); }
          return super.save(...args);
        }
      } });
      const before = saves; fail = true;
      await tool.edit(page, 1);
      await says(page, /Injected failure\./);
      assert.equal(/next edit will try again/.test(page.text(tool.status)), transient);
      await tool.edit(page, 2);
      if (transient) await says(page, tool.saved); else await pause(100);
      assert.equal(saves - before, transient ? 2 : 1);
      const reopened = await open();
      if (transient) tool.shows(reopened, 2); else assert.match(page.text(tool.status), /unavailable/);
    });
  }

  test(`${tool.name}: a flush saves the latest edit at once, also when an older version is being written`, async t => {
    useFakeStorage(t);
    const page = await loaded();
    assert.deepEqual(await page.flush(), [], 'nothing pending');
    await tool.edit(page, 1);
    const first = await page.flush();
    await tool.edit(page, 2);
    const waits = await page.flush();
    assert.deepEqual([first.length, waits.length], [1, 1]);
    await Promise.all([...first, ...waits]);
    assert.match(page.text(tool.status), tool.saved);
    assert.equal(await page.guarded(), false, 'the flush resolves the leave prompt');
    tool.shows(await open(), 2);
  });

  test(`${tool.name}: a flush tries a paused save once and never rejects`, async t => {
    const storage = useFakeStorage(t), page = await loaded();
    storage.failPut = quota();
    await tool.edit(page, 1);
    await says(page, /storage is full/);
    storage.failPut = quota();
    await Promise.all(await page.flush());
    assert.equal(storage.failPut, null);
    assert.equal(await page.guarded(), true, 'a failed flush leaves the leave prompt armed');
    await Promise.all(await page.flush());
    tool.shows(await open(), 1);
  });

  test(`${tool.name}: with recovery off a flush saves nothing and the leave prompt stays armed`, async t => {
    useFakeStorage(t);
    const page = await loaded(), other = await open();
    await tool.edit(other, 5);
    await says(other, tool.saved);
    await tool.edit(page, 1);
    await says(page, /Another page changed/);
    assert.deepEqual(await page.flush(), []);
    assert.equal(await page.guarded(), true);
    tool.shows(await open(), 5);
  });

  test(`${tool.name}: opening a file asks before it replaces work that is in no file, also when recovery saved it`, async t => {
    useFakeStorage(t);
    const files = [], asked = questions(), page = await open({ ...downloads(files), confirm: asked.confirm });
    const key = name => page.$(tool.history + name);
    await tool.load(page); await tool.edit(page, 3);
    await fire(page.$(tool.file.save), 'click');
    const song = () => new File([files[0]], tool.file.name);
    await pick(page, tool.file.id, song());
    assert.equal(asked.count, 0, 'the current state is the file that was just written');
    await tool.edit(page, 4); await tool.edit(page, 5); await fire(key('undo'), 'click');
    await says(page, tool.saved);
    assert.equal(await page.guarded(), false, 'saved work with undo history leaves without a question');

    await pick(page, tool.file.id, song());
    assert.equal(asked.count, 1);
    tool.shows(page, 4);
    assert.deepEqual([key('undo').disabled, key('redo').disabled], [false, false]);
    await fire(key('redo'), 'click'); tool.shows(page, 5);
    await fire(key('undo'), 'click'); tool.shows(page, 4);

    asked.answer = true;
    await pick(page, tool.file.id, song());
    assert.equal(asked.count, 2); tool.shows(page, 3);
    await pick(page, tool.file.id, song());
    assert.equal(asked.count, 2, 'the current state is the file that was just opened');
    await tool.edit(page, 6); await fire(key('undo'), 'click');
    asked.answer = false;
    await pick(page, tool.file.id, song());
    assert.equal(asked.count, 3, 'an undone edit is still work that redo can bring back');
    await fire(key('redo'), 'click'); tool.shows(page, 6);
    await says(page, tool.saved);

    const again = questions(), reopened = await open({ confirm: again.confirm });
    assert.equal(await reopened.guarded(), false);
    await pick(reopened, tool.file.id, song());
    assert.equal(again.count, 1, 'restored work is in no file that this page knows of');
    tool.shows(reopened, 6);
  });

  test(`${tool.name}: work in a portable file needs no leave prompt when recovery cannot save it`, async t => {
    const storage = useFakeStorage(t), files = [], page = await loaded(downloads(files));
    storage.failPut = quota();
    await tool.edit(page, 1);
    await says(page, /storage is full/);
    assert.equal(await page.guarded(), true);
    await fire(page.$(tool.file.save), 'click');
    assert.equal(files.length, 1);
    assert.equal(await page.guarded(), false);
    storage.failPut = quota();
    await tool.edit(page, 2);
    await says(page, /storage is full/);
    assert.equal(await page.guarded(), true, 'the file does not hold the newer edit');
  });

  test(`${tool.name}: an opened file still being saved locally keeps the guard, so that the rack waits for it`, async t => {
    useFakeStorage(t);
    const files = [], page = await loaded(downloads(files));
    await tool.edit(page, 1); await fire(page.$(tool.file.save), 'click');
    await tool.edit(page, 2); await says(page, tool.saved);
    await pick(page, tool.file.id, new File([files[0]], tool.file.name));
    assert.equal(await page.guarded(), true);
    await Promise.all(await page.flush());
    assert.equal(await page.guarded(), false);
    tool.shows(await open(), 1);
  });

  test(`${tool.name}: an opened file keeps the guard while its save is running, also after the save was started`, async t => {
    useFakeStorage(t);
    const files = [];
    let gate = null, release;
    const page = await loaded({ ...downloads(files), [tool.Store.name]: class extends tool.Store { async save(...args) { await gate; return super.save(...args); } } });
    await tool.edit(page, 1); await says(page, tool.saved); await fire(page.$(tool.file.save), 'click');
    gate = new Promise(resolve => { release = resolve; });
    await pick(page, tool.file.id, new File([files[0]], tool.file.name));
    await says(page, /^Saving local/);
    assert.equal(await page.guarded(), true, 'the running save is not finished');
    release(); await says(page, tool.saved);
    assert.equal(await page.guarded(), false);
  });

  test(`${tool.name}: closing a close-up first saves work that only a file holds, and asks nothing`, async t => {
    const storage = useFakeStorage(t), files = [], page = await loaded(downloads(files));
    storage.failPut = quota();
    await tool.edit(page, 1);
    await says(page, /storage is full/);
    await fire(page.$(tool.file.save), 'click');
    assert.equal(await page.guarded(), false, 'the browser itself has nothing to ask: the file holds the work');
    assert.deepEqual(await page.close(), { saves: 1, asks: false });
    tool.shows(await open(), 1);
  });

  test(`${tool.name}: a close-up whose save fails again asks only for work that is in no file`, async t => {
    const storage = useFakeStorage(t), page = await loaded(downloads([]));
    storage.failPut = quota();
    await tool.edit(page, 1);
    await says(page, /storage is full/);
    await fire(page.$(tool.file.save), 'click');
    storage.failPut = quota();
    assert.deepEqual(await page.close(), { saves: 1, asks: false }, 'the file holds the work');
    assert.equal(storage.failPut, null, 'the save was tried');
    storage.failPut = quota();
    await tool.edit(page, 2);
    await says(page, /storage is full/);
    storage.failPut = quota();
    assert.deepEqual(await page.close(), { saves: 1, asks: true }, 'the file does not hold the newer edit');
    // The user stays, saves a file and closes again: every close tries once.
    await fire(page.$(tool.file.save), 'click');
    assert.deepEqual(await page.close(), { saves: 1, asks: false });
    assert.equal(await page.guarded(), false);
    tool.shows(await open(), 2);
  });

  test(`${tool.name}: a close-up whose save is too slow asks only for work that is in no file`, async t => {
    const storage = useFakeStorage(t);
    let gate = null, release;
    const page = await loaded({ ...downloads([]), [tool.Store.name]: class extends tool.Store { async save(...args) { await gate; return super.save(...args); } } });
    for (const inFile of [true, false]) {
      storage.failPut = quota();
      await tool.edit(page, inFile ? 1 : 2);
      await says(page, /storage is full/);
      if (inFile) await fire(page.$(tool.file.save), 'click');
      gate = new Promise(resolve => { release = resolve; });
      assert.deepEqual(await page.close({ slow: true }), { saves: 1, asks: !inFile });
      release(); await says(page, tool.saved);
    }
  });

  test(`${tool.name}: with recovery off for good, work in a file closes without a save or a question`, async t => {
    useFakeStorage(t);
    const page = await loaded(downloads([])), other = await open();
    await tool.edit(other, 5); await says(other, tool.saved);
    await tool.edit(page, 1); await says(page, /Another page changed/);
    assert.deepEqual(await page.close(), { saves: 0, asks: true }, 'the work is only in this page');
    await fire(page.$(tool.file.save), 'click');
    assert.deepEqual(await page.close(), { saves: 0, asks: false });
    assert.equal(await page.guarded(), false);
    tool.shows(await open(), 5);
  });

  if (tool.tracks) test(`${tool.name}: opening a file asks for imported audio nobody edited and for work that only redo holds`, async t => {
    useFakeStorage(t);
    const files = [], asked = questions(), page = await open({ ...downloads(files), confirm: asked.confirm });
    const key = name => page.$(tool.history + name), tracks = () => page.$(tool.tracks).children.length;
    const song = () => new File([files[0]], tool.file.name), count = [];
    await tool.load(page); await fire(page.$(tool.file.save), 'click');
    await tool.load(page); await says(page, tool.saved);
    await pick(page, tool.file.id, song());
    count.push(asked.count); assert.equal(tracks(), 2, 'the file does not hold the second import');
    await fire(key('undo'), 'click'); await fire(key('undo'), 'click');
    assert.equal(tracks(), 0); await says(page, tool.saved);
    await pick(page, tool.file.id, song());
    count.push(asked.count); assert.deepEqual([tracks(), key('redo').disabled], [0, false], 'redo still holds both imports');
    await fire(key('redo'), 'click'); await fire(key('redo'), 'click'); assert.equal(tracks(), 2);
    asked.answer = true;
    await pick(page, tool.file.id, song());
    count.push(asked.count); assert.equal(tracks(), 1);
    assert.deepEqual(count, [1, 2, 3]);
  });

  test(`${tool.name}: opening a file in a page without any work asks nothing`, async t => {
    const files = [], page = await (useFakeStorage(t), loaded(downloads(files)));
    await tool.edit(page, 1); await fire(page.$(tool.file.save), 'click');
    useFakeStorage(t);
    const asked = questions(), empty = await open({ confirm: asked.confirm });
    await pick(empty, tool.file.id, new File([files[0]], tool.file.name));
    assert.equal(asked.count, 0); tool.shows(empty, 1);
  });

  test(`${tool.name}: leaving while the page still loads its recovery asks nothing`, async t => {
    useFakeStorage(t);
    await loaded();
    const page = await tool.open(quick);
    assert.doesNotMatch(page.text(tool.status), tool.ready, 'the restore is still running');
    assert.equal(await page.guarded(), false);
    await says(page, tool.ready);
    assert.equal(await page.guarded(), false);
  });
}

test('arranger: a running import and a typed, not applied trim count as unsaved work', async t => {
  const storage = useFakeStorage(t);
  const [, , arranger] = TOOLS, files = [], asked = questions();
  const page = await arranger.open({ ...quick, ...downloads(files), confirm: asked.confirm });
  await until(() => arranger.ready.test(page.text('arr-recovery')), 'the restore');
  page.$('arr-import').files = [await wavFile()];
  const importing = fire(page.$('arr-import'), 'change');
  assert.equal(await page.guarded(), true);
  await importing;
  await until(() => arranger.saved.test(page.text('arr-recovery')), 'the save');
  await fire(page.$('arr-save'), 'click');
  assert.equal(await page.guarded(), false);
  page.$('arr-trim-from-0').value = '100';
  assert.equal(await page.guarded(), true);
  await pick(page, 'arr-open', new File([files[0]], 'Song.daewaeb-arrangement'));
  assert.equal(asked.count, 1); assert.equal(page.$('arr-trim-from-0').value, '100');
  // Also after the rack has requested a save, which cannot store a value that is not applied.
  storage.failPut = quota();
  await arranger.edit(page, 1); await until(() => /storage is full/.test(page.text('arr-recovery')), 'the failed save');
  await fire(page.$('arr-save'), 'click');
  page.$('arr-trim-from-0').value = '200';
  assert.deepEqual(await page.close(), { saves: 1, asks: true });
});

// The recorder saves whole takes and, while recording, a partial copy after 1 s and then every 5 s.
const RATE = 8000, SAVED = 'Local recovery saved. Download a separate WAV backup.', NO_DRAFT = 'No active recovery pending.';
async function openRecorder(overrides = {}) {
  let node;
  const stream = { getTracks: () => [{ stop() {} }], getAudioTracks: () => [{ readyState: 'live', addEventListener() {} }] };
  class AudioWorkletNode {
    constructor() { node = this; this.port = { sent: [], postMessage(data) { this.sent.push(data); }, close() {} }; }
    connect() {} disconnect() {}
  }
  class AudioContext {
    constructor() { this.sampleRate = RATE; this.state = 'running'; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    async close() { this.state = 'closed'; }
  }
  // The page's own timers must not keep Node running after a failed test or a download.
  const page = await openPage('recorder.js', { overrides: {
    setTimeout: (...args) => setTimeout(...args).unref(), setInterval: (...args) => setInterval(...args).unref(),
    AudioContext, AudioWorkletNode, Option: class {}, globalThis: { AudioContext, AudioWorkletNode },
    navigator: { mediaDevices: { enumerateDevices: async () => [], getUserMedia: async () => stream } },
    resumePreviewContext: async () => {}, ...overrides
  } });
  const status = () => ['state', 'recovery', 'draft-status'].map(id => page.text('rec-' + id)).join(' | ');
  const says = (id, text) => until(() => page.text('rec-' + id).startsWith(text), () => `${id}: ${text} (now: ${status()})`);
  await says('state', 'Ready.');
  return {
    ...page, says, status, port: () => node.port,
    disabled: id => page.$('rec-' + id).disabled,
    async start() { page.$('rec-start').onclick(); await says('state', 'Recording'); },
    /** Deliver whole blocks of captured audio and let any partial checkpoint settle. */
    async capture(frames) {
      for (let left = frames; left > 0; left -= 2000) node.port.onmessage({ data: { type: 'pcm', channels: [new Float32Array(2000).fill(.25)] } });
      await pause(60);
    },
    /** Press Stop; `ack` delivers the worklet's acknowledgement. */
    stop({ ack = true } = {}) { page.$('rec-stop').onclick(); if (ack) node.port.onmessage({ data: { type: 'end', reason: 'stopped' } }); }
  };
}
const stored = async () => {
  const takes = new RecorderRecoveryStore(), drafts = new RecorderDraftStore();
  try { return { take: (await takes.read()).take?.frames ?? null, partial: (await drafts.read()).take?.frames ?? null }; }
  finally { await takes.close(); await drafts.close(); }
};

test('recorder: a take that could not be saved does not stop the next take from being saved', async t => {
  const storage = useFakeStorage(t), page = await openRecorder();
  storage.failPut = quota();
  await page.start(); await page.capture(2000); page.stop();
  await page.says('recovery', 'Recovery not saved: Local media recovery storage is full. Download WAV to preserve this take. The next take will try again.');
  assert.equal(await page.guarded(), true, 'the only copy is in this page');
  storage.failPut = quota(); await pause(120);
  assert.ok(storage.failPut, 'no write without a new take');
  storage.failPut = null;
  await until(() => !page.disabled('start'), 'Start to unlock');
  await page.start(); await page.capture(4000); page.stop();
  await page.says('recovery', SAVED);
  assert.equal(await page.guarded(), false);
  assert.deepEqual(await stored(), { take: 4000, partial: null });
});

test('recorder: another page\'s take stays untouched and recovery stays off after that conflict', async t => {
  useFakeStorage(t);
  const page = await openRecorder(), other = await openRecorder();
  await other.start(); await other.capture(6000); other.stop(); await other.says('recovery', SAVED);
  for (const text of ['Recovery not saved: Another page changed', 'Local recovery unavailable.']) {
    await page.start(); await page.capture(2000); page.stop();
    await page.says('recovery', text);
    assert.doesNotMatch(page.text('rec-recovery'), /try again/);
    assert.equal(await page.guarded(), true);
  }
  assert.deepEqual(await stored(), { take: 6000, partial: null });
});

test('recorder: a failed partial checkpoint never locks Start after the finished take is saved', async t => {
  const storage = useFakeStorage(t), page = await openRecorder();
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  storage.failPut = quota();
  await page.capture(5 * RATE);
  await page.says('draft-status', 'Active recovery not updated: Local media recovery storage is full.');
  storage.failPut = quota();
  await page.capture(6 * RATE);
  assert.ok(storage.failPut, 'a full disk is not retried with every block of audio');
  storage.failPut = null;
  page.stop(); await page.says('recovery', SAVED);
  assert.equal(page.text('rec-draft-status'), NO_DRAFT);
  assert.equal(page.disabled('start'), false);
  assert.deepEqual(await stored(), { take: 12 * RATE, partial: null });
  // The next take is protected again.
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  page.stop(); await page.says('recovery', SAVED);
});

test('recorder: a partial discarded in another tab does not lock Start here', async t => {
  useFakeStorage(t);
  const page = await openRecorder();
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  const other = await openRecorder();
  await other.says('draft-status', 'Recovered active recording: 8000 frames.');
  other.$('rec-draft-discard').onclick(); await other.says('draft-status', NO_DRAFT);
  await page.capture(5 * RATE);
  await page.says('draft-status', 'Active recovery not updated: Another page changed');
  page.stop(); await page.says('recovery', SAVED);
  assert.match(page.text('rec-draft-status'), /^Partial recovery is paused in this page: .* The finalized take is saved\. Reload to resume partial recovery\.$/);
  assert.equal(page.disabled('start'), false); assert.equal(page.disabled('draft-download'), true);
  assert.deepEqual(await stored(), { take: 6 * RATE, partial: null });
});

test('recorder: a partial that cannot be removed is reported and does not lock Start', async t => {
  const storage = useFakeStorage(t);
  // Fail only the removal of the partial copy, after the finished take was written.
  const page = await openRecorder({ RecorderDraftStore: class extends RecorderDraftStore { discard(token) { storage.failPut = quota(); return super.discard(token); } } });
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  page.stop(); await page.says('recovery', SAVED);
  assert.match(page.text('rec-draft-status'), /^The partial copy of this take was not removed: .* The finalized take is saved\./);
  assert.equal(page.disabled('start'), false);
  assert.deepEqual(await stored(), { take: RATE, partial: RATE });
});

test('recorder: when the finished take cannot be saved the partial copy is kept and can be discarded', async t => {
  const storage = useFakeStorage(t), page = await openRecorder();
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  storage.failPut = quota();
  page.stop(); await page.says('recovery', 'Recovery not saved:');
  await page.says('draft-status', 'Recovered active recording: 8000 frames.');
  assert.equal(page.disabled('start'), true); assert.equal(page.disabled('draft-discard'), false);
  storage.failPut = quota();
  page.$('rec-draft-discard').onclick();
  await page.says('draft-status', 'Active recovery not discarded: Local media recovery storage is full. Download if needed, then try again.');
  assert.deepEqual(await stored(), { take: null, partial: RATE });
  assert.equal(page.disabled('draft-discard'), false);
  page.$('rec-draft-discard').onclick(); await page.says('draft-status', NO_DRAFT);
  assert.equal(page.disabled('start'), false);
});

test('recorder: a flush never stops or saves a running recording', async t => {
  useFakeStorage(t);
  const page = await openRecorder();
  assert.deepEqual(await page.flush(), []);
  await page.start(); await page.capture(2000);
  assert.deepEqual(await page.flush(), []);
  assert.equal(page.text('rec-state'), 'Recording'); assert.deepEqual(page.port().sent, []);
  assert.equal(await page.guarded(), true);
  assert.deepEqual(await stored(), { take: null, partial: null });
  page.stop(); await page.says('recovery', SAVED);
});

test('recorder: a flush waits for the save of a stopped take, also while it is being finalized', async t => {
  useFakeStorage(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const page = await openRecorder({ RecorderRecoveryStore: class extends RecorderRecoveryStore { async save(...args) { await gate; return super.save(...args); } } });
  await page.start(); await page.capture(RATE);
  page.stop({ ack: false });
  const early = await page.flush(); assert.equal(early.length, 1);
  page.port().onmessage({ data: { type: 'end', reason: 'stopped' } });
  const late = await page.flush(); assert.equal(late.length, 1);
  let settled = 0; for (const wait of [...early, ...late]) wait.then(() => settled++);
  await pause(50); assert.equal(settled, 0, 'the take is not written yet');
  release(); await Promise.all([...early, ...late]);
  assert.equal(page.text('rec-recovery'), SAVED);
  assert.deepEqual(await stored(), { take: RATE, partial: null });
  assert.deepEqual(await page.flush(), []);
});

test('recorder: a flush after a take that could not be finalized waits for its partial copy', async t => {
  useFakeStorage(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const page = await openRecorder({
    RecorderDraftStore: class extends RecorderDraftStore { async save(...args) { await gate; return super.save(...args); } },
    RecorderTake: class extends RecorderTake { finish() { throw new Error('Injected finalization failure'); } }
  });
  await page.start(); await page.capture(RATE); page.stop();
  assert.equal(page.text('rec-state'), 'Recording could not be finalized.');
  assert.equal(await page.guarded(), true, 'the partial copy is not stored yet');
  const waits = await page.flush(); assert.equal(waits.length, 1);
  let settled = false; waits[0].then(() => { settled = true; });
  await pause(50); assert.equal(settled, false);
  release(); await Promise.all(waits);
  assert.deepEqual(await stored(), { take: null, partial: RATE });
  assert.equal(page.disabled('draft-download'), false);
  assert.equal(await page.guarded(), false, 'all that is left of the take is stored');
});

test('recorder: leaving asks for a partial copy that only this page still holds, until it is downloaded', async t => {
  useFakeStorage(t);
  const files = [];
  let broken = false;
  const page = await openRecorder({ ...downloads(files), RecorderTake: class extends RecorderTake { finish() { if (broken) throw new Error('Injected finalization failure'); return super.finish(); } } });
  await page.start(); await page.capture(2000); page.stop(); await page.says('recovery', SAVED);
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  const other = await openRecorder();
  other.$('rec-draft-discard').onclick(); await other.says('draft-status', NO_DRAFT);
  await page.capture(5 * RATE); await page.says('draft-status', 'Active recovery not updated: Another page changed');
  broken = true; page.stop();
  await page.says('draft-status', 'Recovered active recording: 8000 frames. Download this partial recording before reloading.');
  assert.deepEqual(await stored(), { take: 2000, partial: null });
  assert.equal(await page.guarded(), true, 'only this page has the partial copy');
  assert.deepEqual(await page.close(), { saves: 0, asks: true });
  page.$('rec-draft-download').onclick();
  assert.equal(files.length, 1); assert.equal(await page.guarded(), false, 'the partial copy is in a file');
});

test('recorder: a downloaded take needs no question for its own partial copy', async t => {
  const storage = useFakeStorage(t), page = await openRecorder(downloads([]));
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  const other = await openRecorder();
  other.$('rec-draft-discard').onclick(); await other.says('draft-status', NO_DRAFT);
  await page.capture(5 * RATE); await page.says('draft-status', 'Active recovery not updated: Another page changed');
  storage.failPut = quota(); page.stop();
  await page.says('draft-status', 'Recovered active recording: 8000 frames. Download this partial recording before reloading.');
  assert.equal(await page.guarded(), true, 'neither the take nor its partial copy is stored');
  page.$('rec-save').onclick();
  assert.equal(await page.guarded(), false, 'the file holds the whole take');
});

test('recorder: a downloaded partial copy does not answer for a later one', async t => {
  useFakeStorage(t);
  let broken = false;
  const page = await openRecorder({ ...downloads([]), RecorderTake: class extends RecorderTake { finish() { if (broken) throw new Error('Injected finalization failure'); return super.finish(); } } });
  broken = true;
  await page.start(); await page.capture(RATE); await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  page.stop(); await page.says('draft-status', 'Recovered active recording: 8000 frames. Download or explicitly discard');
  page.$('rec-draft-download').onclick(); page.$('rec-draft-discard').onclick(); await page.says('draft-status', NO_DRAFT);
  await page.start(); await page.capture(RATE); await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  const other = await openRecorder();
  other.$('rec-draft-discard').onclick(); await other.says('draft-status', NO_DRAFT);
  await page.capture(5 * RATE); await page.says('draft-status', 'Active recovery not updated: Another page changed');
  page.stop(); await page.says('draft-status', 'Recovered active recording: 8000 frames. Download this partial recording');
  assert.equal(await page.guarded(), true, 'the second partial copy is only here');
});

for (const [failure, saved, later] of [
  [quota(), 'The partial copy of this take was not removed: Local media recovery storage is full. The finalized take is saved. The partial copy may show again after a reload.',
    'The partial copy of an earlier take was not removed: Local media recovery storage is full. It may show again after a reload.'],
  [new Error('Injected failure'), 'Partial recovery is paused in this page: Injected failure. The finalized take is saved. Reload to resume partial recovery.',
    'Partial recovery is paused in this page: Injected failure. Reload to resume partial recovery.']
]) test(`recorder: the partial copy line of a saved take does not speak of the next one, which is not saved (${failure.message})`, async t => {
  const storage = useFakeStorage(t), again = failure.name === 'QuotaExceededError';
  let failures = 1;
  const page = await openRecorder({ RecorderDraftStore: class extends RecorderDraftStore {
    async discard(token) { if (failures-- > 0) { if (!again) throw failure; storage.failPut = failure; } return super.discard(token); }
  } });
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  page.stop(); await page.says('recovery', SAVED);
  assert.equal(page.text('rec-draft-status'), saved);
  await page.start(); await page.capture(2000);
  assert.equal(page.text('rec-draft-status'), later, 'a new take is running');
  storage.failPut = quota(); page.stop();
  await page.says('recovery', 'Recovery not saved:');
  await until(() => !page.disabled('start'), 'the save to end');
  assert.equal(page.text('rec-draft-status'), later, 'this take is not saved');
  assert.equal(await page.guarded(), true);
  assert.deepEqual(await stored(), { take: RATE, partial: RATE });
  if (!again) return;
  await page.start(); await page.capture(4000); page.stop(); await page.says('recovery', SAVED);
  assert.equal(page.text('rec-draft-status'), NO_DRAFT);
  assert.deepEqual(await stored(), { take: 4000, partial: null });
});

test('recorder: leaving asks while a take is recorded, finalized or saved, never for a saved or restored take', async t => {
  useFakeStorage(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  // Hold the removal of the partial copy: a page left at that point would offer it again after a reload.
  const page = await openRecorder({ RecorderDraftStore: class extends RecorderDraftStore { async discard(...args) { await gate; return super.discard(...args); } } });
  assert.equal(await page.guarded(), false);
  await page.start(); await page.capture(RATE); assert.equal(await page.guarded(), true);
  page.stop({ ack: false }); assert.equal(await page.guarded(), true);
  page.port().onmessage({ data: { type: 'end', reason: 'stopped' } });
  assert.equal(await page.guarded(), true);
  await pause(60);
  assert.deepEqual(await stored(), { take: RATE, partial: RATE });
  assert.equal(await page.guarded(), true, 'the save is not finished yet');
  release(); await page.says('recovery', SAVED);
  assert.equal(await page.guarded(), false);
  const reopened = await openRecorder();
  assert.equal(reopened.text('rec-take').startsWith(RATE + ' frames'), true);
  assert.equal(await reopened.guarded(), false);
});

test('recorder: a new take asks before it replaces one that was never downloaded', async t => {
  const storage = useFakeStorage(t), files = [], asked = questions(), { confirm } = asked;
  const page = await openRecorder({ confirm, ...downloads(files) });
  await page.start(); await page.capture(2000); page.stop(); await page.says('recovery', SAVED);
  assert.equal(asked.count, 0);
  page.$('rec-start').onclick(); await pause(20);
  assert.equal(asked.count, 1);
  assert.equal(page.text('rec-state'), 'Recording stopped.'); assert.match(page.text('rec-take'), /^2000 frames/);
  asked.answer = true;
  await page.start(); await page.capture(4000); storage.failPut = quota(); page.stop();
  await page.says('recovery', 'Recovery not saved:');
  assert.equal(asked.count, 2); assert.equal(await page.guarded(), true);
  page.$('rec-save').onclick();
  assert.equal(files.length, 1); assert.equal(await page.guarded(), false, 'the take is in a file');
  asked.answer = false;
  await page.start(); await page.capture(6000); page.stop(); await page.says('recovery', SAVED);
  assert.equal(asked.count, 2, 'a downloaded take is replaced without a question');
  const reopened = await openRecorder({ confirm });
  reopened.$('rec-start').onclick(); await pause(20);
  assert.equal(asked.count, 3); assert.match(reopened.text('rec-take'), /^6000 frames/);
});

for (const partial of ['fails', 'is not due']) {
  test(`recorder: a partial copy that could not be removed goes with the next saved take, whose own partial ${partial}`, async t => {
    const storage = useFakeStorage(t);
    let failures = 2;
    const page = await openRecorder({ RecorderDraftStore: class extends RecorderDraftStore { discard(token) { if (failures-- > 0) storage.failPut = quota(); return super.discard(token); } } });
    await page.start(); await page.capture(RATE);
    await page.says('draft-status', 'Active recovery saved: 8000 frames.');
    page.stop(); await page.says('recovery', SAVED);
    for (const next of [2000, 4000]) {
      await page.start();
      if (partial === 'fails') storage.failPut = quota();
      const frames = partial === 'fails' ? RATE + next : next;
      await page.capture(frames); page.stop(); await page.says('recovery', SAVED);
      const left = await stored(); assert.equal(left.take, frames);
      if (next === 2000) {
        assert.equal(left.partial, RATE);
        assert.match(page.text('rec-draft-status'), /^The partial copy of an earlier take was not removed: .* may show again after a reload\.$/);
      } else {
        assert.equal(left.partial, null);
        assert.equal(page.text('rec-draft-status'), NO_DRAFT);
      }
    }
    await page.start();
    assert.equal(page.text('rec-draft-status'), NO_DRAFT, 'the removed copy is not spoken of again');
    page.stop();
  });
}

test('recorder: partial copies are saved again once a finished take has replaced one', async t => {
  useFakeStorage(t);
  let failure = null;
  const page = await openRecorder({ RecorderDraftStore: class extends RecorderDraftStore { async save(...args) { if (failure) { const error = failure; failure = null; throw error; } return super.save(...args); } } });
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
  failure = new Error('Injected failure');
  await page.capture(5 * RATE);
  await page.says('draft-status', 'Active recovery not updated: Injected failure.');
  await page.capture(5 * RATE);
  assert.match(page.text('rec-draft-status'), /not updated/, 'an unknown failure stops partial copies for this take');
  page.stop(); await page.says('recovery', SAVED);
  await page.start(); await page.capture(RATE);
  await page.says('draft-status', 'Active recovery saved: 8000 frames.');
});

test('recorder: status lines keep their sentences apart when an error has no full stop', async t => {
  useFakeStorage(t);
  const broken = method => ({ [method]: async () => { throw new Error('Injected failure'); } });
  const wrap = (Store, method) => class extends Store { constructor() { super(); Object.assign(this, broken(method)); } };
  const unread = await openRecorder({ RecorderRecoveryStore: wrap(RecorderRecoveryStore, 'read'), RecorderDraftStore: wrap(RecorderDraftStore, 'read') });
  assert.equal(unread.text('rec-recovery'), 'Local recovery unavailable: Injected failure. Record and download manually.');
  assert.equal(unread.text('rec-draft-status'), 'Active recovery unavailable: Injected failure. Recording and WAV download remain available.');
  const uncommitted = await openRecorder({ RecorderRecoveryStore: wrap(RecorderRecoveryStore, 'save'), RecorderDraftStore: wrap(RecorderDraftStore, 'discard') });
  await uncommitted.start(); await uncommitted.capture(RATE); uncommitted.stop();
  await uncommitted.says('recovery', 'Recovery not saved: Injected failure. Download WAV');
  await uncommitted.says('draft-status', 'Recovered active recording:');
  uncommitted.$('rec-draft-discard').onclick();
  await uncommitted.says('draft-status', 'Active recovery not discarded: Injected failure. Download');
  const unsaved = await openRecorder({ RecorderDraftStore: wrap(RecorderDraftStore, 'save') });
  unsaved.$('rec-draft-discard').onclick();
  await unsaved.says('draft-status', 'Active recovery not discarded: Injected failure. Download');
});
