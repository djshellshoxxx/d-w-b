// CloseupManager: a close-up with unsaved work or a running take is never torn down without a save or the user's yes.
// The DOM below is a small stand-in; scripts/closeup_guard_checks.py covers the same paths in a real browser. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CloseupManager } from '../src/rack/ui/closeup.js';

const ORIGIN = 'https://app.example';

class El extends EventTarget {
  constructor(tag) { super(); this.tag = tag; this.kids = []; this.attrs = new Map(); this.up = null; this.hidden = false; this.inert = false; this.dataset = {}; this.style = { setProperty() {} }; this.text = ''; }
  setAttribute(name, value) { this.attrs.set(name, String(value)); if (name === 'src') this.navigations = [...this.navigations ?? [], String(value)]; }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  hasAttribute(name) { return this.attrs.has(name); }
  set src(value) { this.setAttribute('src', value); }
  get textContent() { return this.text + this.kids.map(kid => typeof kid === 'string' ? kid : kid.textContent).join(''); }
  set textContent(value) { this.text = value; this.kids = []; }
  append(...kids) { for (const kid of kids) { if (kid instanceof El) kid.up = this; this.kids.push(kid); } }
  replaceChildren(...kids) { this.text = ''; this.kids = []; this.append(...kids); }
  remove() { if (!this.up) return; this.up.kids = this.up.kids.filter(kid => kid !== this); this.up = null; }
  get isConnected() { return this === globalThis.document.body || Boolean(this.up?.isConnected); }
  all() { return this.kids.flatMap(kid => kid instanceof El ? [kid, ...kid.all()] : []); }
  querySelectorAll() { return this.all().filter(node => ['button', 'iframe'].includes(node.tag)); }
  contains(node) { return node === this || this.all().includes(node); }
  closest() { return null; }
  focus() { globalThis.document.activeElement = this; }
}

/** One embedded page: `pending` is what its beforeunload guard protects, `onFlush` its answer to dwb-flush. */
function toolPage({ pending = false, onFlush = null } = {}) {
  const page = Object.assign(new EventTarget(), { pending, asked: 0, flushes: 0 });
  page.addEventListener('beforeunload', event => { page.asked++; if (page.pending) event.preventDefault(); });
  page.addEventListener('dwb-flush', event => { page.flushes++; onFlush?.(page, event.detail); });
  return page;
}
function setup(t, options = {}) {
  const saved = Object.fromEntries(['document', 'window', 'location', 'HTMLElement'].map(key => [key, globalThis[key]]));
  const log = { confirms: [], windows: [], features: [], blocked: [] };
  let answer = options.answer ?? false;
  const body = new El('body');
  globalThis.HTMLElement = El;
  globalThis.location = { origin: ORIGIN };
  globalThis.document = Object.assign(new EventTarget(), { body, activeElement: body, getElementById: () => body, createElementNS: (_ns, tag) => new El(tag) });
  globalThis.window = Object.assign(new EventTarget(), { confirm: text => { log.confirms.push(text); return answer; } });
  const background = new El('main'), opener = new El('button');
  background.append(opener); body.append(background); opener.focus();
  const manager = new CloseupManager({ background, origin: ORIGIN, flushMs: options.flushMs ?? 2000, timeoutMs: options.timeoutMs,
    onBlocked: title => { log.blocked.push(title); },
    windowOpen: (...args) => { log.windows.push({ url: args[0], name: args[1], stillOpen: manager.isOpen }); log.features.push(args[2]); return options.view ?? null; } });
  t.after(() => { manager.destroy(); for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  const open = (page, tool = 'recorder') => {
    const result = manager.open({ tool, url: `/${tool}/`, title: tool });
    if (page) manager.iframe.contentWindow = page;
    return result;
  };
  const button = text => body.all().find(node => node.tag === 'button' && node.textContent === text);
  return { manager, log, background, opener, open, state: () => body.all().find(node => node.getAttribute('class') === 'dwb-closeup__state'), setAnswer: value => { answer = value; },
    press: text => button(text).dispatchEvent(new Event('click')),
    escape: extra => { const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', repeat: false, ...extra }); globalThis.document.dispatchEvent(event); return event; },
    relay: () => globalThis.window.dispatchEvent(Object.assign(new Event('message'), { origin: ORIGIN, source: manager.iframe.contentWindow, data: { source: 'dwb-embed', type: 'close', tool: 'recorder' } })) };
}
const settle = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

test('a close-up with nothing pending closes at once, without a flush or a prompt', t => {
  const h = setup(t), page = toolPage();
  h.open(page);
  assert.equal(h.background.inert, true);
  assert.equal(h.manager.close(), true);
  assert.equal(h.manager.isOpen, false);
  assert.equal(globalThis.document.activeElement, h.opener);
  assert.equal(h.background.inert, false);
  assert.equal(page.flushes, 0);
  assert.deepEqual(h.log.confirms, []);
  assert.equal(h.manager.close(), true, 'nothing open counts as closed');
});

test('a tool that does not load leaves the focus where it is; Try again hands it to nothing that the next key presses', async t => {
  const h = setup(t, { timeoutMs: 20 });
  h.open();
  const close = globalThis.document.activeElement;
  assert.equal(close.textContent, 'Close');
  for (let n = 0; n < 2; n++) {
    const before = globalThis.document.activeElement;
    await settle(30);
    assert.match(h.state().textContent, /did not load/);
    assert.equal(globalThis.document.activeElement, before, 'a press on Close may be on its way');
    const retry = h.state().all().find(node => node.textContent === 'Try again');
    retry.focus();
    retry.dispatchEvent(new Event('click'));
    assert.match(h.state().textContent, /^Loading/);
    // The button that had the focus is gone. A held Enter repeats, so Close must not get it.
    const { activeElement } = globalThis.document;
    assert.ok(activeElement.isConnected && activeElement.tag !== 'button' && activeElement.up.tag === 'header', activeElement.tag);
  }
});

test('a refused prompt leaves the running take, its frame and the overlay untouched on every way out', async t => {
  const h = setup(t), page = toolPage({ pending: true });
  h.open(page);
  const frame = h.manager.iframe;
  const ways = { 'Close button': () => h.press('Close'), 'Escape outside the frame': () => h.escape(), 'relayed close message': () => h.relay(), 'Pop out': () => h.press('Pop out'), 'close()': () => h.manager.close() };
  let prompts = 0;
  for (const [name, leave] of Object.entries(ways)) {
    leave();
    await settle();
    assert.equal(h.log.confirms.length, ++prompts, `${name} asks once`);
    assert.equal(h.manager.iframe, frame, `${name} keeps the frame`);
    assert.equal(frame.isConnected, true, `${name} keeps the frame mounted`);
    assert.equal(frame.navigations.length, 1, `${name} does not navigate the frame`);
    assert.equal(h.background.inert, true, `${name} keeps the overlay modal`);
    assert.equal(h.state().hidden, true, `${name} leaves the tool visible`);
  }
  assert.deepEqual(h.log.windows, [], 'Pop out opens nothing when the user stays');
  assert.equal(await h.manager.close(), false);
  assert.match(h.log.confirms[0], /recorder.*unsaved/is);
});

test('an accepted prompt closes with one question and no navigation that could ask again', async t => {
  const h = setup(t, { answer: true }), page = toolPage({ pending: true });
  h.open(page);
  const frame = h.manager.iframe;
  assert.equal(await h.manager.close(), true);
  assert.equal(h.manager.isOpen, false);
  assert.equal(h.log.confirms.length, 1);
  assert.deepEqual(frame.navigations, ['/recorder/?embed=1']);
});

test('pending autosave work is saved first and then closes without a prompt', async t => {
  let release;
  const h = setup(t), page = toolPage({ pending: true, onFlush: (self, detail) => detail.waitUntil(new Promise(resolve => { release = () => { self.pending = false; resolve(); }; })) });
  h.open(page, 'piano-roll');
  const leaving = h.manager.close();
  assert.equal(h.manager.isOpen, true, 'the frame stays until the save is done');
  assert.match(h.state().textContent, /Saving piano-roll/);
  assert.equal(h.state().hidden, false);
  release();
  assert.equal(await leaving, true);
  assert.equal(h.manager.isOpen, false);
  assert.deepEqual(h.log.confirms, []);
  assert.equal(globalThis.document.activeElement, h.opener);
});

test('Pop out opens its window only after the close-up has saved and gone', async t => {
  const h = setup(t), page = toolPage({ pending: true, onFlush: (self, detail) => detail.waitUntil(settle().then(() => { self.pending = false; })) });
  h.open(page, 'piano-roll');
  h.press('Pop out');
  h.press('Pop out');
  assert.deepEqual(h.log.windows, []);
  while (h.manager.isOpen) await settle();
  assert.deepEqual(h.log.windows, [], 'not from the end of the save: WebKit opens no window from the work of a frame that is gone');
  await settle(80);
  assert.deepEqual(h.log.windows, [{ url: '/piano-roll/', name: 'dwb-piano-roll', stillOpen: false }], 'a double click opens one window');
  h.open(toolPage(), 'mixer');
  h.press('Pop out');
  assert.equal(h.log.windows.length, 2, 'with nothing pending the window opens inside the click');
  assert.deepEqual(h.log.features, ['noopener', 'noopener']);
  await settle(1000);
  assert.deepEqual([h.log.windows.length, h.log.blocked], [2, []]);
});

test('Pop out long after the click opens a window of its own, or says that the browser blocked it', async t => {
  const save = ms => (self, detail) => detail.waitUntil(settle(ms).then(() => { self.pending = false; }));
  // Up to the last timer made in the click; after it; and nothing to save, so that the question is all there is to wait for.
  for (const [name, onFlush, spent] of [['a save of almost a second', save(5), 980], ['a longer save', save(1050), 1100], ['a question', undefined, 3000]]) {
    for (const view of [null, { opener: 'the rack' }]) await t.test(`${name}, ${view ? 'opened' : 'blocked'}`, async t => {
      const h = setup(t, { view, answer: true }), page = toolPage({ pending: true, onFlush });
      let now = 0;
      t.mock.method(performance, 'now', () => now);
      h.open(page, 'recorder');
      h.press('Pop out');
      now = spent;
      if (onFlush) while (h.manager.isOpen) await settle();
      else for (let n = 0; n < 20; n++) await null; // still inside the click: WebKit lets no later moment open a window
      if (onFlush) await settle(80);
      assert.equal(h.log.windows.length, 1);
      assert.equal(h.log.windows[0].name, '_blank', 'a name would find the window of an earlier Pop out and reload it');
      assert.deepEqual(h.log.features, [undefined], 'only an answer without noopener tells');
      assert.deepEqual(h.log.blocked, view ? [] : ['recorder']);
      if (view) assert.equal(view.opener, null);
      await settle(1000);
      assert.equal(h.log.windows.length, 1);
    });
  }
});

test('a failed or stuck save falls back to the prompt within the time limit', async t => {
  const failed = toolPage({ pending: true, onFlush: (_self, detail) => detail.waitUntil(Promise.reject(new Error('quota'))) });
  const stuck = toolPage({ pending: true, onFlush: (_self, detail) => detail.waitUntil(new Promise(() => {})) });
  const h = setup(t, { flushMs: 20 });
  for (const page of [failed, stuck]) {
    h.setAnswer(false);
    h.open(page);
    assert.equal(await h.manager.close(), false);
    assert.equal(h.manager.isOpen, true);
    assert.equal(h.state().hidden, true, 'the tool is visible again');
    h.setAnswer(true);
    assert.equal(await h.manager.close(), true);
  }
  assert.equal(h.log.confirms.length, 4);
});

test('closing again during the wait joins it: one flush, one prompt', async t => {
  let release;
  const h = setup(t), page = toolPage({ pending: true, onFlush: (_self, detail) => detail.waitUntil(new Promise(resolve => { release = resolve; })) });
  h.open(page);
  const first = h.manager.close();
  h.press('Close'); h.escape(); h.relay();
  assert.equal(h.manager.close(), first);
  release();
  assert.equal(await first, false);
  await settle();
  assert.equal(page.flushes, 1);
  assert.equal(h.log.confirms.length, 1);
});

test('a held Escape key does not ask again', async t => {
  // No flush to wait for, so every close asks at once: a repeat that got through would be seen.
  const h = setup(t), page = toolPage({ pending: true });
  h.open(page);
  h.escape();
  await settle();
  assert.equal(h.log.confirms.length, 1);
  assert.equal(h.escape({ repeat: true }).defaultPrevented, true);
  await settle();
  assert.equal(h.log.confirms.length, 1);
  h.escape();
  await settle();
  assert.equal(h.log.confirms.length, 2, 'a second press asks again');
});

test('only a tool that records is said to have a running recording', async t => {
  const h = setup(t);
  for (const tool of ['recorder', 'piano-roll']) {
    h.open(toolPage({ pending: true }), tool);
    assert.equal(await h.manager.close(), false);
    h.setAnswer(true);
    assert.equal(await h.manager.close(), true);
    h.setAnswer(false);
  }
  const [recorder, , pianoRoll] = h.log.confirms;
  assert.match(recorder, /recorder has unsaved work or a running recording\./);
  assert.match(pianoRoll, /piano-roll has unsaved work\. /);
  assert.doesNotMatch(pianoRoll, /recording/);
});

test('events that run while the question is open neither ask twice nor break it', async t => {
  const h = setup(t), page = toolPage({ pending: true });
  h.open(page);
  let asked = 0, during;
  globalThis.window.confirm = () => { asked++; during = h.manager.close(); h.press('Pop out'); return false; };
  const first = h.manager.close();
  assert.equal(during, first);
  assert.equal(await first, false);
  assert.equal(asked, 1);
  assert.deepEqual(h.log.windows, []);
  globalThis.window.confirm = () => { h.manager.destroy(); return true; };
  assert.equal(await h.manager.close(), true);
  assert.equal(h.manager.isOpen, false);
});

test('the page that is in the frame after the wait is the one that is asked', async t => {
  const h = setup(t), first = toolPage({ pending: true, onFlush: (_self, detail) => detail.waitUntil(settle()) });
  h.open(first);
  const leaving = h.manager.close();
  h.manager.iframe.contentWindow = toolPage();
  assert.equal(await leaving, true);
  assert.deepEqual(h.log.confirms, []);
});

test('leaving the rack page tears everything down without a prompt, also during the wait', async t => {
  const h = setup(t, { flushMs: 20 }), page = toolPage({ pending: true, onFlush: (_self, detail) => detail.waitUntil(new Promise(() => {})) });
  h.open(page);
  const leaving = h.manager.close();
  const next = h.manager.open({ tool: 'mixer', url: '/mixer/', title: 'Mixer' });
  h.manager.destroy();
  assert.equal(h.manager.isOpen, false);
  assert.equal(await leaving, true);
  assert.equal(await next, false);
  assert.equal(h.manager.isOpen, false, 'a waiting open() does not come back after destroy()');
  assert.deepEqual(h.log.confirms, []);
});

test('a frame that cannot be asked (cross-origin or never loaded) closes', t => {
  const h = setup(t);
  h.open({ dispatchEvent() { throw new DOMException('Blocked a frame', 'SecurityError'); } });
  assert.equal(h.manager.close(), true);
  h.open(null);
  assert.equal(h.manager.close(), true);
  assert.deepEqual(h.log.confirms, []);
});

test('open() replaces a clean close-up at once, and one with work only when the user agrees', async t => {
  const h = setup(t);
  h.open(toolPage());
  assert.equal(h.open(toolPage({ pending: true }), 'arranger'), true);
  const kept = h.manager.iframe;
  assert.equal(h.manager.open({ tool: 'x', url: 'https://evil.example/' }), false, 'a bad url is an error and asks nothing');
  assert.deepEqual(h.log.confirms, []);
  const refused = h.manager.open({ tool: 'mixer', url: '/mixer/', title: 'Mixer' });
  assert.ok(refused, 'staying is not the error result');
  assert.equal(await refused, false);
  assert.equal(h.manager.iframe, kept);
  h.setAnswer(true);
  assert.equal(await h.manager.open({ tool: 'mixer', url: '/mixer/', title: 'Mixer' }), true);
  assert.equal(h.manager.iframe.getAttribute('src'), '/mixer/?embed=1');
  assert.equal(h.manager.close(), true);
  assert.equal(globalThis.document.activeElement, h.opener, 'focus still returns to the first opener');
});
