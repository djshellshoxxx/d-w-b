// Tests for src/rack/embed.js: pure helpers (origin check, message validation, link and Escape policy) and
// initEmbed wiring against a fake window/document. Standalone pages must stay inert. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  EMBED_BOOT_SNIPPET, EMBED_CLASS, EMBED_SOURCE, HOST_SOURCE, isEmbedded, isFramed, cleanText, cleanTool, makeEmbedMessage,
  parseEmbedMessage, parseHostMessage, isTrustedMessage, safeNavigateTarget, classifyLink, shouldRelayEscape, describeTarget, initEmbed
} from '../src/rack/embed.js';
import { xorshift, pick, int } from './rack-core-helpers.js';

const ORIGIN = 'http://localhost:4173';

// ---------------------------------------------------------------- fake window/document

function fakeEnv({ search = '?embed=1', origin = ORIGIN, framed = true, readyState = 'complete', title = 'Piano Roll · dæwæb' } = {}) {
  const posted = [];
  const parent = { postMessage: (message, target) => posted.push({ message, target }) };
  const registry = [];
  const target = name => ({
    name,
    addEventListener(type, fn, options) { registry.push({ owner: name, type, fn, options }); },
    removeEventListener(type, fn) { const i = registry.findIndex(item => item.owner === name && item.type === type && item.fn === fn); if (i >= 0) registry.splice(i, 1); }
  });
  const win = { ...target('window'), location: { search, origin, href: `${origin}/piano-roll/${search}` }, opened: [], open(...args) { this.opened.push(args); return null; } };
  win.parent = framed ? parent : win;
  const classes = new Set();
  const focused = [];
  const main = { attrs: new Map(), hasAttribute(name) { return this.attrs.has(name); }, setAttribute(name, value) { this.attrs.set(name, value); }, focus(options) { focused.push(options); } };
  const doc = {
    ...target('document'), readyState, title,
    documentElement: { classList: { add: name => classes.add(name), contains: name => classes.has(name) } },
    querySelector: selector => (/main/.test(selector) ? main : null)
  };
  win.document = doc;
  const dispatch = (owner, type, event) => registry.filter(item => item.owner === owner && item.type === type).forEach(item => {
    if (item.options?.once) registry.splice(registry.indexOf(item), 1);
    item.fn(event);
  });
  return { win, doc, parent, posted, registry, classes, focused, main, dispatch };
}

/** initEmbed against a fake env. */
const init = (page, env) => initEmbed(page, { window: env.win, document: env.doc });

function click(href, { target = null, download = false, button = 0, ...flags } = {}) {
  const anchor = {
    href, hasAttribute: name => (name === 'download' ? download : false), getAttribute: name => (name === 'target' ? target : null),
    closest(selector) { return selector === 'a[href]' ? anchor : null; }
  };
  return { target: anchor, button, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...flags };
}

const key = (target, extra = {}) => ({
  key: 'Escape', defaultPrevented: false, repeat: false, isComposing: false, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
  target: { tagName: 'BUTTON', getAttribute: () => '', closest: () => null, isContentEditable: false, ...target }, ...extra
});

// ---------------------------------------------------------------- pure helpers

test('isEmbedded accepts only embed=1 (first parameter) and never throws', () => {
  const yes = ['?embed=1', 'embed=1', '?x=1&embed=1', '?embed=1&x=2', '?embed=%31', '?embed=1&embed=0'];
  const no = ['', '?', '?embed', '?embed=0', '?embed=11', '?embed=true', '?EMBED=1', '?embed=0&embed=1', '?xembed=1', '?x=embed%3D1', '?embed=+1'];
  for (const search of yes) assert.equal(isEmbedded(search), true, search);
  for (const search of no) assert.equal(isEmbedded(search), false, search);
  for (const bad of [undefined === 0, null, 5, {}, []]) assert.equal(isEmbedded(bad), false);
  assert.equal(isEmbedded('?embed=1'.padEnd(100000, 'x')), false);
});

test('the inline boot snippet in the pages is equivalent to isEmbedded', () => {
  const searches = ['', '?embed=1', '?embed=1&a=2', '?a=2&embed=1', '?embed=0', '?embed=11', '?embed=%31', '?embed=0&embed=1', '?EMBED=1', '?embed'];
  for (const search of searches) {
    const classes = new Set();
    const context = { URLSearchParams, location: { search }, document: { documentElement: { classList: { add: name => classes.add(name) } } } };
    vm.runInNewContext(EMBED_BOOT_SNIPPET, context);
    assert.equal(classes.has(EMBED_CLASS), isEmbedded(search), search);
  }
  const broken = { URLSearchParams, get location() { throw new Error('no location'); }, document: {} };
  assert.doesNotThrow(() => vm.runInNewContext(EMBED_BOOT_SNIPPET, broken));
});

test('isFramed detects a distinct parent and survives hostile objects', () => {
  const top = {}; top.parent = top;
  assert.equal(isFramed(top), false);
  assert.equal(isFramed({ parent: {} }), true);
  assert.equal(isFramed({}), false);
  assert.equal(isFramed(null), false);
  assert.equal(isFramed({ get parent() { throw new Error('cross-origin'); } }), false);
});

test('cleanText and cleanTool bound and sanitise', () => {
  assert.equal(cleanText('  Piano\u0000 Roll‮  '), 'Piano Roll');
  assert.equal(cleanText('x'.repeat(200)).length, 80);
  assert.equal(cleanText(42), '');
  assert.equal(cleanText(null), '');
  for (const good of ['piano-roll', 'mixer', 'a', 'x'.repeat(32)]) assert.equal(cleanTool(good), good);
  for (const bad of ['', 'Piano Roll', '-x', 'x'.repeat(33), 'a/b', '__proto__', 'constructor!', 5, null, undefined]) assert.equal(cleanTool(bad), 'unknown');
});

test('makeEmbedMessage builds frozen, bounded messages and rejects bad input', () => {
  const ready = makeEmbedMessage('ready', { tool: 'mixer', title: ' Mixer\u0007 ' });
  assert.deepEqual(ready, { source: EMBED_SOURCE, type: 'ready', tool: 'mixer', title: 'Mixer' });
  assert.ok(Object.isFrozen(ready));
  assert.deepEqual(makeEmbedMessage('close', { tool: 'mixer', title: 'ignored' }), { source: EMBED_SOURCE, type: 'close', tool: 'mixer' });
  assert.deepEqual(makeEmbedMessage('navigate', { tool: 'x', href: 'http://a/b' }), { source: EMBED_SOURCE, type: 'navigate', tool: 'x', href: 'http://a/b' });
  assert.throws(() => makeEmbedMessage('navigate', { tool: 'x' }), TypeError);
  assert.throws(() => makeEmbedMessage('navigate', { tool: 'x', href: 'x'.repeat(3000) }), TypeError);
  assert.throws(() => makeEmbedMessage('explode'), TypeError);
  assert.throws(() => makeEmbedMessage('__proto__'), TypeError);
  assert.equal(makeEmbedMessage('close', { tool: 'Bad Tool' }).tool, 'unknown');
});

test('parseEmbedMessage accepts exactly the three shapes and nothing else', () => {
  const ok = [
    { source: 'dwb-embed', type: 'ready', tool: 'piano-roll', title: 'Piano Roll' },
    { source: 'dwb-embed', type: 'ready', tool: 'piano-roll', title: '' },
    { source: 'dwb-embed', type: 'close', tool: 'mixer' },
    { source: 'dwb-embed', type: 'navigate', tool: 'mixer', href: 'http://localhost/x/' }
  ];
  for (const message of ok) {
    const parsed = parseEmbedMessage(message);
    assert.deepEqual({ ...parsed }, Object.fromEntries(Object.entries(message).filter(([name]) => name !== 'source')));
    assert.ok(Object.isFrozen(parsed));
  }
  const hostile = [
    null, undefined, 0, 'ready', [], [ok[0]], () => ok[0], new Map(), Object.create({ source: 'dwb-embed', type: 'close', tool: 'x' }),
    { source: 'other', type: 'close', tool: 'x' }, { type: 'close', tool: 'x' }, { source: 'dwb-embed', type: 'explode', tool: 'x' },
    { source: 'dwb-embed', type: 'close' }, { source: 'dwb-embed', type: 'close', tool: 'Bad Tool' }, { source: 'dwb-embed', type: 'close', tool: 'x', title: 'extra' },
    { source: 'dwb-embed', type: 'ready', tool: 'x' }, { source: 'dwb-embed', type: 'ready', tool: 'x', title: 5 },
    { source: 'dwb-embed', type: 'ready', tool: 'x', title: 'x'.repeat(81) }, { source: 'dwb-embed', type: 'ready', tool: 'x', title: ' padded ' },
    { source: 'dwb-embed', type: 'ready', tool: 'x', title: 'bad\u0000' }, { source: 'dwb-embed', type: 'ready', tool: 'x', title: 't', href: 'h' },
    { source: 'dwb-embed', type: 'navigate', tool: 'x' }, { source: 'dwb-embed', type: 'navigate', tool: 'x', href: '' },
    { source: 'dwb-embed', type: 'navigate', tool: 'x', href: 'h'.repeat(3000) }, { source: 'dwb-embed', type: 'navigate', tool: 'x', href: 5 },
    JSON.parse('{"source":"dwb-embed","type":"close","tool":"x","__proto__":{"admin":true}}'),
    JSON.parse('{"__proto__":{"source":"dwb-embed"},"source":"dwb-embed","type":"close","tool":"x"}'),
    { get source() { return 'dwb-embed'; }, type: 'close', tool: 'x' },
    Object.defineProperty({ source: 'dwb-embed', type: 'close', tool: 'x' }, 'hidden', { value: 1, enumerable: false }),
    { [Symbol('s')]: 1, source: 'dwb-embed', type: 'close', tool: 'x' }
  ];
  for (const message of hostile) assert.equal(parseEmbedMessage(message), null);
  assert.equal({}.admin, undefined);
});

test('parseHostMessage accepts hello and focus only', () => {
  assert.deepEqual({ ...parseHostMessage({ source: HOST_SOURCE, type: 'hello' }) }, { type: 'hello' });
  assert.deepEqual({ ...parseHostMessage({ source: 'dwb-host', type: 'focus' }) }, { type: 'focus' });
  for (const bad of [null, 'hello', { source: 'dwb-host' }, { source: 'dwb-host', type: 'close' }, { source: 'dwb-embed', type: 'hello' },
    { source: 'dwb-host', type: 'hello', extra: 1 }, [], { get source() { return 'dwb-host'; }, type: 'hello' }]) assert.equal(parseHostMessage(bad), null);
});

test('isTrustedMessage needs the pinned window and a real same-origin origin', () => {
  const frame = {};
  const other = {};
  assert.equal(isTrustedMessage({ origin: ORIGIN, source: frame }, { origin: ORIGIN, source: frame }), true);
  assert.equal(isTrustedMessage({ origin: 'http://evil.example', source: frame }, { origin: ORIGIN, source: frame }), false);
  assert.equal(isTrustedMessage({ origin: ORIGIN, source: other }, { origin: ORIGIN, source: frame }), false);
  assert.equal(isTrustedMessage({ origin: ORIGIN, source: null }, { origin: ORIGIN, source: null }), false);
  assert.equal(isTrustedMessage({ origin: 'null', source: frame }, { origin: 'null', source: frame }), false);
  assert.equal(isTrustedMessage({ origin: '', source: frame }, { origin: '', source: frame }), false);
  assert.equal(isTrustedMessage({ origin: ORIGIN, source: frame }, { origin: undefined, source: frame }), false);
  assert.equal(isTrustedMessage({ origin: ORIGIN, source: frame }, undefined), false);
  assert.equal(isTrustedMessage(null, { origin: ORIGIN, source: frame }), false);
  assert.equal(isTrustedMessage({ get origin() { throw new Error('x'); }, source: frame }, { origin: ORIGIN, source: frame }), false);
});

test('safeNavigateTarget only passes same-origin http(s) without credentials', () => {
  assert.equal(safeNavigateTarget('/mixer/?session=a', ORIGIN), `${ORIGIN}/mixer/?session=a`);
  assert.equal(safeNavigateTarget(`${ORIGIN}/bridge/#x`, ORIGIN), `${ORIGIN}/bridge/#x`);
  assert.equal(safeNavigateTarget('../mixer/', ORIGIN, `${ORIGIN}/piano-roll/`), `${ORIGIN}/mixer/`);
  for (const bad of ['http://evil.example/', '//evil.example/', 'javascript:alert(1)', 'data:text/html,hi', 'blob:http://localhost:4173/x', `http://user:pw@localhost:4173/`,
    'file:///etc/passwd', '', 5, null, 'x'.repeat(3000), 'http://localhost:4174/']) assert.equal(safeNavigateTarget(bad, ORIGIN), null, String(bad).slice(0, 30));
  assert.equal(safeNavigateTarget('/x', 'null'), null);
});

test('classifyLink decides allow / parent / external / suppress', () => {
  const page = `${ORIGIN}/piano-roll/?embed=1`;
  const decide = (href, extra = {}) => classifyLink({ href, pageHref: page, origin: ORIGIN, ...extra });
  assert.equal(decide(`${ORIGIN}/mixer/`), 'parent');
  assert.equal(decide(`${ORIGIN}/mixer/`, { target: '_self' }), 'parent');
  assert.equal(decide(`${ORIGIN}/mixer/`, { target: '_top' }), 'parent');
  assert.equal(decide(`${ORIGIN}/mixer/`, { target: '_parent' }), 'parent');
  assert.equal(decide(`${ORIGIN}/piano-roll/?embed=1&session=x`), 'parent');
  assert.equal(decide('https://example.org/'), 'external');
  assert.equal(decide('https://example.org/', { target: '_top' }), 'external');
  assert.equal(decide('http://localhost:9999/'), 'external');
  assert.equal(decide(`${ORIGIN}/piano-roll/?embed=1#section`), 'allow');
  assert.equal(decide(`${page}#`), 'allow');
  assert.equal(decide('blob:http://localhost:4173/abc'), 'allow');
  assert.equal(decide(`${ORIGIN}/out.wav`, { download: true }), 'allow');
  assert.equal(decide('https://example.org/x', { download: true }), 'allow');
  assert.equal(decide('https://example.org/', { target: '_blank' }), 'allow');
  assert.equal(decide(`${ORIGIN}/mixer/`, { target: 'daewaeb-main-mixer' }), 'allow');
  for (const href of ['javascript:alert(1)', 'data:text/html,<b>x', 'file:///etc/passwd', 'mailto:a@b.c', 'ftp://x/y', 'not a url', '']) assert.equal(decide(href), 'suppress', href);
  assert.equal(classifyLink({ href: `${ORIGIN}/mixer/`, pageHref: 'not a page url', origin: ORIGIN }), 'suppress');
  assert.equal(classifyLink({ href: `${ORIGIN}/mixer/`, pageHref: page, origin: 'null' }), 'external');
});

test('shouldRelayEscape relays only unhandled, unmodified Escape outside text entry, menus, dialogs and drags', () => {
  const base = { key: 'Escape' };
  assert.equal(shouldRelayEscape(base), true);
  assert.equal(shouldRelayEscape({ ...base, target: { tag: 'BUTTON' } }), true);
  assert.equal(shouldRelayEscape({ ...base, target: { tag: 'BODY' } }), true);
  assert.equal(shouldRelayEscape({ ...base, target: { tag: 'INPUT', type: 'range' } }), true);
  assert.equal(shouldRelayEscape({ ...base, target: { tag: 'INPUT', type: 'checkbox' } }), true);
  assert.equal(shouldRelayEscape({ ...base, target: { tag: 'INPUT', type: 'file' } }), true);
  assert.equal(shouldRelayEscape({ ...base, target: { tag: 'DIV', role: 'grid' } }), true);
  for (const target of [{ tag: 'INPUT', type: 'text' }, { tag: 'input', type: 'number' }, { tag: 'INPUT' }, { tag: 'TEXTAREA' }, { tag: 'SELECT' }, { editable: true },
    { inDialog: true }, { tag: 'DIV', role: 'listbox' }, { tag: 'DIV', role: 'combobox' }, { tag: 'UL', role: 'menu' }, { tag: 'DIV', role: 'dialog' }]) {
    assert.equal(shouldRelayEscape({ ...base, target }), false, JSON.stringify(target));
  }
  for (const extra of [{ key: 'Enter' }, { key: 'esc' }, { defaultPrevented: true }, { repeat: true }, { isComposing: true }, { ctrlKey: true }, { altKey: true },
    { metaKey: true }, { shiftKey: true }, { pointerActive: true }]) assert.equal(shouldRelayEscape({ ...base, ...extra }), false, JSON.stringify(extra));
  assert.equal(shouldRelayEscape(null), false);
  assert.equal(shouldRelayEscape(undefined), false);
});

test('describeTarget reads tag, type, role and dialog containment defensively', () => {
  const element = { tagName: 'INPUT', type: 'text', isContentEditable: false, getAttribute: name => (name === 'role' ? 'textbox' : ''), closest: selector => (/dialog/.test(selector) ? {} : null) };
  assert.deepEqual(describeTarget(element), { tag: 'INPUT', type: 'text', editable: false, role: 'textbox', inDialog: true });
  assert.deepEqual(describeTarget(null), { tag: '', type: '', editable: false, role: '', inDialog: false });
  const hostile = { tagName: 'DIV', getAttribute() { throw new Error('x'); }, closest() { throw new Error('y'); } };
  assert.deepEqual(describeTarget(hostile), { tag: 'DIV', type: '', editable: false, role: '', inDialog: false });
});

// ---------------------------------------------------------------- initEmbed

test('standalone pages stay inert: no class, no listeners, no messages', () => {
  for (const search of ['', '?session=a', '?embed=0', '?embed=true', '?media=1']) {
    const env = fakeEnv({ search });
    const handle = init({ tool: 'piano-roll', title: 'Piano Roll' }, env);
    assert.equal(handle.embedded, false);
    assert.equal(handle.framed, false);
    assert.equal(handle.requestClose(), false);
    assert.doesNotThrow(() => handle.dispose());
    assert.equal(env.classes.size, 0);
    assert.equal(env.registry.length, 0);
    assert.equal(env.posted.length, 0);
  }
  assert.equal(initEmbed({ tool: 'x' }, { window: null }).embedded, false);
  assert.equal(initEmbed(undefined, {}).embedded, false);
});

test('?embed=1 outside a frame (window === parent) adds the class and does nothing else', () => {
  const env = fakeEnv({ framed: false });
  const handle = init({ tool: 'mixer', title: 'Mixer' }, env);
  assert.equal(handle.embedded, true);
  assert.equal(handle.framed, false);
  assert.ok(env.classes.has('dwb-embed'));
  assert.equal(env.registry.length, 0);
  assert.equal(env.posted.length, 0);
  assert.equal(handle.requestClose(), false);
});

test('a framed page announces ready to the parent with its own origin as target, once, after load', () => {
  const env = fakeEnv({ readyState: 'loading' });
  const handle = init({ tool: 'piano-roll', title: 'Piano Roll' }, env);
  assert.equal(handle.framed, true);
  assert.ok(env.classes.has('dwb-embed'));
  assert.equal(env.posted.length, 0);
  env.dispatch('window', 'load', {});
  assert.equal(env.posted.length, 1);
  assert.equal(env.posted[0].target, ORIGIN);
  assert.deepEqual(env.posted[0].message, { source: 'dwb-embed', type: 'ready', tool: 'piano-roll', title: 'Piano Roll' });
  assert.deepEqual({ ...parseEmbedMessage(env.posted[0].message) }, { type: 'ready', tool: 'piano-roll', title: 'Piano Roll' });
  assert.equal(env.registry.filter(item => item.type === 'load').length, 0, 'load listener is once');
});

test('ready is sent immediately when the document is already complete; the title falls back to the document title', () => {
  const env = fakeEnv({ title: 'Audio editor · dæwæb' });
  init({ tool: 'audio-editor' }, env);
  assert.equal(env.posted.length, 1);
  assert.equal(env.posted[0].message.title, 'Audio editor');
  const env2 = fakeEnv({ title: '' });
  init({ tool: 'Not Valid', title: '\u0000' }, env2);
  assert.deepEqual(env2.posted[0].message, { source: 'dwb-embed', type: 'ready', tool: 'unknown', title: '' });
});

test('an opaque origin never receives messages (same-origin only) but the layout class still applies', () => {
  for (const origin of ['null', '']) {
    const env = fakeEnv({ origin });
    const handle = init({ tool: 'mixer', title: 'Mixer' }, env);
    assert.ok(env.classes.has('dwb-embed'));
    assert.equal(env.posted.length, 0);
    assert.equal(env.registry.length, 0);
    assert.equal(handle.requestClose(), false);
  }
});

test('a throwing parent postMessage is swallowed', () => {
  const env = fakeEnv();
  env.win.parent.postMessage = () => { throw new Error('detached'); };
  assert.doesNotThrow(() => init({ tool: 'mixer', title: 'Mixer' }, env));
});

test('host hello re-announces and host focus focuses main; untrusted or malformed messages are ignored', () => {
  const env = fakeEnv();
  init({ tool: 'recorder', title: 'Recorder' }, env);
  assert.equal(env.posted.length, 1);
  const trusted = data => ({ origin: ORIGIN, source: env.win.parent, data });
  env.dispatch('window', 'message', trusted({ source: 'dwb-host', type: 'hello' }));
  assert.equal(env.posted.length, 2);
  env.dispatch('window', 'message', trusted({ source: 'dwb-host', type: 'focus' }));
  assert.equal(env.focused.length, 1);
  assert.deepEqual(env.focused[0], { preventScroll: true });
  assert.equal(env.main.attrs.get('tabindex'), '-1');
  const ignored = [
    { origin: 'http://evil.example', source: env.win.parent, data: { source: 'dwb-host', type: 'hello' } },
    { origin: ORIGIN, source: {}, data: { source: 'dwb-host', type: 'hello' } },
    { origin: ORIGIN, source: null, data: { source: 'dwb-host', type: 'hello' } },
    trusted({ source: 'dwb-host', type: 'close' }), trusted({ source: 'dwb-embed', type: 'hello' }), trusted('hello'), trusted(null),
    trusted({ source: 'dwb-host', type: 'hello', extra: 1 }), { origin: 'null', source: env.win.parent, data: { source: 'dwb-host', type: 'hello' } }
  ];
  for (const event of ignored) env.dispatch('window', 'message', event);
  assert.equal(env.posted.length, 2);
  assert.equal(env.focused.length, 1);
});

test('hello before load does not announce early (the load announcement covers it)', () => {
  const env = fakeEnv({ readyState: 'loading' });
  init({ tool: 'recorder', title: 'Recorder' }, env);
  env.dispatch('window', 'message', { origin: ORIGIN, source: env.win.parent, data: { source: 'dwb-host', type: 'hello' } });
  assert.equal(env.posted.length, 0);
  env.dispatch('window', 'load', {});
  assert.equal(env.posted.length, 1);
});

test('Escape is relayed as close with the guards of shouldRelayEscape, including pointer drags', () => {
  const env = fakeEnv();
  const handle = init({ tool: 'arranger', title: 'Arranger' }, env);
  const closes = () => env.posted.filter(item => item.message.type === 'close').length;
  env.dispatch('window', 'keydown', key({}));
  assert.equal(closes(), 1);
  assert.deepEqual(env.posted.at(-1), { message: { source: 'dwb-embed', type: 'close', tool: 'arranger' }, target: ORIGIN });
  env.dispatch('window', 'keydown', key({ tagName: 'INPUT', type: 'text' }));
  env.dispatch('window', 'keydown', key({}, { defaultPrevented: true }));
  env.dispatch('window', 'keydown', key({}, { key: 'Enter' }));
  env.dispatch('window', 'keydown', key({}, { shiftKey: true }));
  assert.equal(closes(), 1);
  env.dispatch('window', 'pointerdown', {});
  env.dispatch('window', 'keydown', key({}));
  assert.equal(closes(), 1, 'no close during a pointer drag');
  env.dispatch('window', 'pointerup', {});
  env.dispatch('window', 'keydown', key({}));
  assert.equal(closes(), 2);
  env.dispatch('window', 'pointerdown', {});
  env.dispatch('window', 'pointercancel', {});
  env.dispatch('window', 'keydown', key({}));
  assert.equal(closes(), 3);
  assert.equal(handle.requestClose(), true);
  assert.equal(closes(), 4);
});

test('same-origin links are routed to the parent, cross-origin links open in a new tab, unsafe links are suppressed', () => {
  const env = fakeEnv();
  init({ tool: 'effects', title: 'Effects rack' }, env);
  const sent = () => env.posted.filter(item => item.message.type === 'navigate');
  let event = click(`${ORIGIN}/mixer/?session=x`);
  env.dispatch('document', 'click', event);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(sent().at(-1), { message: { source: 'dwb-embed', type: 'navigate', tool: 'effects', href: `${ORIGIN}/mixer/?session=x` }, target: ORIGIN });
  event = click('https://example.org/docs');
  env.dispatch('document', 'click', event);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(env.win.opened, [['https://example.org/docs', '_blank', 'noopener,noreferrer']]);
  assert.equal(sent().length, 1);
  event = click('javascript:alert(1)');
  env.dispatch('document', 'click', event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(sent().length, 1);
  assert.equal(env.win.opened.length, 1);
  for (const harmless of [click('blob:http://localhost:4173/x'), click(`${ORIGIN}/out.wav`, { download: true }), click(`${ORIGIN}/piano-roll/?embed=1#top`),
    click('https://example.org/', { target: '_blank' }), click(`${ORIGIN}/mixer/`, { ctrlKey: true }), click(`${ORIGIN}/mixer/`, { metaKey: true }), click(`${ORIGIN}/mixer/`, { shiftKey: true }),
    click(`${ORIGIN}/mixer/`, { altKey: true }), click(`${ORIGIN}/mixer/`, { button: 1 }), { ...click(`${ORIGIN}/mixer/`), defaultPrevented: true }, { target: { closest: () => null }, button: 0, defaultPrevented: false }]) {
    harmless.preventDefault = harmless.preventDefault ?? (() => { harmless.defaultPrevented = true; });
    const before = harmless.defaultPrevented;
    env.dispatch('document', 'click', harmless);
    assert.equal(harmless.defaultPrevented, before);
  }
  assert.equal(sent().length, 1);
  assert.equal(env.win.opened.length, 1);
});

test('dispose removes every listener and allows a fresh init; a second init returns the same handle', () => {
  const env = fakeEnv();
  const first = init({ tool: 'mixer', title: 'Mixer' }, env);
  const count = env.registry.length;
  assert.ok(count >= 6);
  assert.equal(init({ tool: 'other', title: 'Other' }, env), first);
  assert.equal(env.registry.length, count);
  first.dispose();
  assert.equal(env.registry.length, 0);
  const second = init({ tool: 'mixer', title: 'Mixer' }, env);
  assert.notEqual(second, first);
  assert.ok(env.registry.length >= 6);
});

// ---------------------------------------------------------------- seeded fuzz

test('seeded fuzz: message parsers never throw and accepted messages are exactly what makeEmbedMessage produces', () => {
  const GARBAGE = [null, undefined, 0, -1, NaN, 1e999, '', 'x', 'x'.repeat(100), 'x'.repeat(3000), 'ready', 'close', 'navigate', 'hello', 'focus', 'dwb-embed', 'dwb-host', 'piano-roll',
    '__proto__', 'constructor', true, [], {}, { a: 1 }, 'http://localhost:4173/mixer/', 'javascript:1', '\u0000', '‮'];
  const keys = ['source', 'type', 'tool', 'title', 'href', 'extra', '__proto__'];
  const valid = [
    { source: 'dwb-embed', type: 'ready', tool: 'piano-roll', title: 'Piano Roll' },
    { source: 'dwb-embed', type: 'close', tool: 'mixer' },
    { source: 'dwb-embed', type: 'navigate', tool: 'mixer', href: 'http://localhost:4173/mixer/' },
    { source: 'dwb-host', type: 'focus' }
  ];
  let accepted = 0;
  for (let seed = 1; seed <= 600; seed++) {
    const r = xorshift(seed * 7919);
    const message = r() < 0.15 ? {} : { ...pick(r, valid) };
    for (let i = int(r, 0, 3); i > 0; i--) {
      const field = pick(r, keys);
      if (r() < 0.3) delete message[field];
      else message[field] = r() < 0.6 ? pick(r, GARBAGE) : pick(r, ['dwb-embed', 'ready', 'close', 'navigate', 'piano-roll', 'Title', 'http://localhost/']);
    }
    let parsed;
    assert.doesNotThrow(() => { parsed = parseEmbedMessage(message); parseHostMessage(message); }, `seed ${seed}`);
    if (parsed) {
      accepted++;
      const rebuilt = makeEmbedMessage(parsed.type, parsed);
      assert.deepEqual({ ...rebuilt }, { source: EMBED_SOURCE, ...parsed });
    }
  }
  assert.ok(accepted >= 20 && accepted < 600, `accepted ${accepted}`);
  assert.equal({}.admin, undefined);
});
