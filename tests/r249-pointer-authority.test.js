import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

// Direct production queue functions, synthetic DOM and authority boundary.
const source = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8');
const start = source.indexOf('function editAuthority()');
const boundary = source.indexOf('\nfunction updateRangeReadout(', start);
assert.ok(start >= 0 && boundary > start, 'production queue source missing');
const excerpt = source.slice(start, boundary);
function fixture(mode) {
  const range = new EventTarget(), window = new EventTarget();
  const commands = [], pendingRanges = new Map();
  const controller = {mode, engine: {}, client: mode === 'connected' ? {epoch: 1} : null,
    value: .4, async dispatch(value) {commands.push(value); this.value = value;}};
  const ctx = {window, controller, pendingRanges, pendingActions: 0, commandChain: Promise.resolve(),
    $: () => range, syncUnloadGuard() {}, feedback() {}, syncProject() {}, updateRangeReadout() {},
    setTimeout: fn => fn, clearTimeout() {}};
  const api = runInNewContext(excerpt + '\n({queueRange,flushRanges,drain:()=>commandChain})', ctx);
  api.queueRange('attack', value => value, () => controller.value);
  range.value = '.4';
  const emit = (type, values = {}, target = range) => {
    const e = new Event(type, {cancelable: true});
    for (const [key, value] of Object.entries(values)) Object.defineProperty(e, key, {value});
    target.dispatchEvent(e); return e;
  };
  const pointer = (type, target = range, id = 1) => emit(type, {pointerId: id, button: 0, isPrimary: true}, target);
  const key = () => emit('keydown', {key: 'ArrowLeft', repeat: false});
  const input = value => {range.value = String(value); emit('input');};
  const flush = async () => {api.flushRanges(); await api.drain();};
  const transition = () => {controller.mode = mode === 'connected' ? 'standalone' : 'connected';
    controller.engine = {}; controller.client = mode === 'connected' ? null : {epoch: 2}; controller.value = .4;};
  return {controller, commands, range, window, pointer, key, input, emit, flush, transition};
}
for (const mode of ['connecting', 'connected']) {
  for (const release of ['pointerup', 'pointercancel']) {
    test(`${mode}: stale pointer survives focus/key/capture loss until ${release}`, async () => {
      const f = fixture(mode);
      f.pointer('pointerdown'); f.transition();
      f.emit('blur'); f.emit('focus'); f.pointer('lostpointercapture');
      assert.equal(f.key().defaultPrevented, true);
      f.input(.82); await f.flush();
      assert.equal(f.controller.value, .4); assert.equal(Number(f.range.value), .4);
      assert.deepEqual(f.commands, []);
      // A release from a different pointer cannot end the active gesture.
      f.pointer(release, f.window, 2); assert.equal(f.key().defaultPrevented, true);
      f.pointer(release, f.window); assert.equal(f.key().defaultPrevented, false);
      f.input(.39); await f.flush(); assert.deepEqual(f.commands, [.39]);
      f.pointer('pointerdown'); f.input(.7); f.pointer('pointerup', f.window);
      await f.flush(); assert.deepEqual(f.commands, [.39, .7]);
    });
  }
}
test('same-authority mixed pointer and key retain ordinary editing', async () => {
  const f = fixture('connected');
  f.pointer('pointerdown'); f.input(.6); await f.flush();
  assert.equal(f.key().defaultPrevented, false); f.input(.55); await f.flush();
  f.input(.8); f.pointer('pointerup', f.window); await f.flush();
  assert.deepEqual(f.commands, [.6, .55, .8]);
});
