// Front modules of the C1 rack devices (no DOM): module contract, panel specs validate against the UI kit model,
// every descriptor parameter is reachable, descriptor ids are used, and the pure text helpers are honest.
// DOM behaviour is covered by scripts/rack-devices-qa.py. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEVICE_KINDS, getKind } from '../src/rack/core/device-kinds.js';
import { normalizeSpec } from '../src/rack/ui/model.js';
import * as devices from '../src/rack/devices/index.js';
import * as power from '../src/rack/devices/power.js';
import * as bridge from '../src/rack/devices/bridge.js';
import * as sequencer from '../src/rack/devices/sequencer.js';
import * as synth from '../src/rack/devices/synth.js';
import * as drums from '../src/rack/devices/drums.js';
import * as mixer from '../src/rack/devices/mixer.js';
import * as monitor from '../src/rack/devices/monitor.js';
import * as recorder from '../src/rack/devices/recorder.js';
import * as generic from '../src/rack/devices/generic.js';
import { linkStatus } from '../src/rack/devices/draw/parts.js';
import { EM_DASH } from '../src/rack/devices/draw/index.js';

const MODS = { power, bridge, sequencer, synth, drums, mixer, monitor, recorder };
const device = kind => ({ id: `${kind}-1`, kind, params: {} });

/** Param ids referenced by a spec's items (knob / fader / button / jack with `param`). */
const specParams = sp => sp.sections.flatMap(s => s.items).filter(i => i.param).map(i => i.param);

test('index exposes every C1 kind statically and the C2 kinds lazily', () => {
  for (const kind of Object.keys(MODS)) assert.equal(devices.KINDS[kind], MODS[kind], kind);
  assert.deepEqual([...devices.LAZY_KINDS].sort(), ['arranger', 'audio-editor', 'contour-eq', 'drift-delay', 'export', 'patchbay', 'plugin-wam', 'plugin-wclap', 'press-compressor']);
  assert.equal(typeof devices.renderFront, 'function');
  assert.equal(typeof devices.preloadFronts, 'function');
  assert.equal(typeof devices.sanitizeLive, 'function');
  assert.equal(Object.getPrototypeOf(devices.KINDS), null);
});

test('allActions lists every action once, sorted, and always includes open', () => {
  const all = devices.allActions();
  assert.deepEqual(all, [...new Set(all)].sort());
  assert.ok(all.includes('open'));
  for (const mod of Object.values(MODS)) for (const a of mod.ACTIONS) assert.ok(all.includes(a), a);
  for (const a of ['play', 'pause', 'stop', 'sequence', 'night-mode', 'audition', 'trigger', 'rec', 'snap', 'velocity', 'tool-draw']) assert.ok(all.includes(a), a);
});

test('each module exports the front contract', () => {
  for (const [kind, mod] of Object.entries(MODS)) {
    assert.equal(mod.KIND, kind);
    assert.equal(typeof mod.front, 'function', kind);
    assert.equal(typeof mod.spec === 'function' || kind === 'x', true, kind);
    assert.equal(Object.isFrozen(mod.ACTIONS), true, kind);
    assert.equal(Object.isFrozen(mod.PARAMS), true, kind);
    assert.ok(new Set(mod.ACTIONS).size === mod.ACTIONS.length, kind);
    for (const a of mod.ACTIONS) assert.match(a, /^[a-z][a-z0-9-]*$/, `${kind} ${a}`);
    for (const a of mod.HOLD_ACTIONS ?? []) assert.ok(mod.ACTIONS.includes(a), `${kind} hold ${a}`);
  }
});

test('panel specs are valid kit specs with the descriptor height and model', () => {
  for (const [kind, mod] of Object.entries(MODS)) {
    const d = getKind(kind);
    const sp = mod.spec(device(kind), d);
    const model = normalizeSpec(sp);
    assert.ok(model, kind);
    assert.equal(sp.units, d.units, kind);
    assert.equal(sp.model, d.model, kind);
    assert.equal(sp.deviceId, `${kind}-1`);
    assert.ok(sp.sections.length >= 1 && sp.sections.length <= 24, kind);
    for (const s of sp.sections) assert.ok(s.items.length <= 64, kind);
  }
});

test('spec params are descriptor ids and PARAMS lists reachable params that exist', () => {
  for (const [kind, mod] of Object.entries(MODS)) {
    const d = getKind(kind);
    for (const p of mod.PARAMS) assert.ok(Object.hasOwn(d.params, p), `${kind}: PARAMS ${p} not in descriptor`);
    for (const p of specParams(mod.spec(device(kind), d))) {
      const knownPort = d.ports.some(port => port.id === p);
      assert.ok(Object.hasOwn(d.params, p) || knownPort, `${kind}: spec param ${p} unknown`);
    }
  }
});

test('every descriptor parameter of a C1 kind is reachable on its front', () => {
  for (const [kind, mod] of Object.entries(MODS)) {
    const d = getKind(kind);
    assert.deepEqual([...mod.PARAMS].sort(), Object.keys(d.params).sort(), `${kind}: unreachable or extra params`);
  }
  assert.equal(mixer.PARAMS.length, 4 + 8 * 4);
  assert.equal(new Set(mixer.PARAMS).size, mixer.PARAMS.length);
});

test('kinds with a screen declare the tool the screen opens', () => {
  for (const kind of ['sequencer', 'synth', 'drums', 'mixer', 'recorder']) assert.ok(typeof getKind(kind).tool === 'string' && getKind(kind).tool.length > 0, kind);
  assert.equal(getKind('synth').tool, 'instruments');
  assert.equal(getKind('drums').tool, 'instruments');
});

test('descriptor-initial values flow into the spec (no invented numbers)', () => {
  const rec = recorder.spec({ id: 'r', kind: 'recorder', params: { 'input-gain': 0.25, phantom: 1 } }, getKind('recorder'));
  const items = rec.sections.flatMap(s => s.items);
  assert.equal(items.find(i => i.param === 'input-gain').value, 0.25);
  assert.equal(items.find(i => i.param === 'phantom').on, true);
  const br = bridge.spec({ id: 'b', kind: 'bridge', params: { tempo: 97 } }, getKind('bridge'));
  assert.equal(br.sections.flatMap(s => s.items).find(i => i.param === 'tempo').value, 97);
  const pw = power.spec({ id: 'p', kind: 'power', params: { on: 0 } }, getKind('power'));
  assert.equal(pw.sections.flatMap(s => s.items).find(i => i.param === 'on').on, false);
});

test('power: engine text is real or hyphenated', () => {
  assert.equal(power.engineText(null), `${'AUDIO ----'.padEnd(16)}\n${'-----HZ ---MS'.padEnd(16)}`);
  const t = power.engineText({ audioState: 'running', sampleRate: 48000, baseLatency: 0.0213 });
  assert.match(t, /AUDIO RUNNING/);
  assert.match(t, /48000HZ 21\.3MS/);
  for (const row of t.split('\n')) assert.equal(row.length, 16);
});

test('bridge: display model never invents a reading', () => {
  const none = bridge.displayModel(null);
  assert.ok(Object.values(none).some(v => typeof v === 'string' && (v.includes(EM_DASH) || /-/.test(v))));
  const real = bridge.displayModel({ position: 4.5, playing: true, bpm: 120, beatsPerBar: 4, projectName: 'Demo', saveStatus: 'saved', peers: [{ name: 'a', connected: true }, { name: 'b', connected: false }] });
  assert.match(real.bbt, /^002\.1\./);
  assert.match(JSON.stringify(real), /Demo|DEMO/);
});

test('sequencer: status text and screen scene from telemetry only', () => {
  assert.equal(sequencer.statusText(null), `${'BPM ---  N---'.padEnd(16)}\n${'D--- MIDI ---/S'.padEnd(16)}`);
  assert.match(sequencer.statusText({ bpm: 120, notes: [1, 2], drums: [], midiPerSec: 14 }), /BPM 120  N2/);
  assert.equal(sequencer.screenScene(null, 270, 142).empty, true);
  assert.equal(sequencer.screenScene({ notes: [], drums: [] }, 270, 142).empty, false);
  assert.deepEqual([...sequencer.PARAMS], []);
  assert.deepEqual([...sequencer.SNAPS], ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32']);
});

test('synth: voice text and sketch follow real values', () => {
  assert.equal(synth.voiceText(null), 'VOICES --');
  assert.equal(synth.voiceText({ voices: 3 }), 'VOICES  3');
  assert.equal(synth.voiceText({ voices: 500 }), 'VOICES 99');
  const d = getKind('synth');
  const sc = synth.screenScene({ params: { waveform: 3, cutoff: 500 } }, d, null, null);
  assert.ok(sc.texts.some(t => t.text === 'WAVE SQR'));
  assert.ok(sc.texts.some(t => t.text === `PEAK ${EM_DASH}`));
  assert.ok(synth.screenScene({ params: {} }, d, { peak: 0.5 }, null).texts.some(t => /PEAK -6\.0 dB/.test(t.text)));
  assert.ok(synth.screenScene({ params: {} }, d, null, { peak: 0.5 }).texts.some(t => /PEAK -6\.0 dB/.test(t.text)));
  assert.deepEqual([...synth.HOLD_ACTIONS], ['audition']);
});

test('drums: bar step follows the playhead and is dark without one', () => {
  assert.equal(drums.barStep(undefined), -1);
  assert.equal(drums.barStep(NaN), -1);
  assert.equal(drums.barStep(-1), -1);
  assert.equal(drums.barStep(0), 0);
  assert.equal(drums.barStep(1), 4);
  assert.equal(drums.barStep(3.99), 15);
  assert.equal(drums.barStep(4), 0);
  assert.equal(drums.barStep(6, 3), 0);
  assert.equal(drums.barStep(1e9), drums.barStep(1e9 % 4));
  assert.equal(drums.screenScene(null).empty, true);
  assert.deepEqual(drums.PADS.map(p => p.voice), ['kick', 'snare', 'hat']);
  assert.deepEqual([...drums.HOLD_ACTIONS], ['trigger']);
});

test('mixer: strip names are real or CH n; params cover 8 strips', () => {
  assert.equal(mixer.stripName(0, null), 'CH 1');
  assert.equal(mixer.stripName(7, { channels: [] }), 'CH 8');
  assert.equal(mixer.stripName(1, { channels: [{ id: 'a', name: 'x' }, { id: 'b', name: 'Drums & Bass', peak: 0 }] }), 'DRUMS ');
  assert.equal(mixer.stripName(0, { channels: [{ id: 'a', name: '   ' }] }), 'CH 1');
  for (let n = 1; n <= 8; n++) for (const k of ['gain', 'pan', 'mute', 'solo']) assert.ok(mixer.PARAMS.includes(`${k}${n}`), `${k}${n}`);
});

test('monitor: readout is real or hyphenated', () => {
  assert.equal(monitor.peakLcd(undefined), '---.-');
  assert.equal(monitor.peakLcd(NaN), '---.-');
  assert.equal(monitor.peakLcd(-1), '---.-');
  assert.equal(monitor.peakLcd(0), '-INF');
  assert.equal(monitor.peakLcd(0.5), '-6.0');
  assert.equal(monitor.readoutText(NaN, null, null), `${'LEVEL ---'.padEnd(16)}\n${'PEAK ---.- DB'.padEnd(16)}`);
  assert.match(monitor.readoutText(0.8, { peak: 0.5 }, null), /LEVEL 80%/);
  assert.match(monitor.readoutText(0.8, null, { peak: 0.5 }), /PEAK -6\.0 DB/);
  assert.match(monitor.readoutText(0.8, { peakL: 0.25, peakR: 0.5 }, null), /PEAK -6\.0 DB/);
  assert.match(monitor.readoutText(2, null, null), /LEVEL 100%/);
});

test('recorder: counter, state and phantom honesty', () => {
  assert.equal(recorder.counterText(undefined), '-- -- --.-');
  assert.equal(recorder.counterText(3723.4), '01 02 03.4');
  assert.equal(recorder.stateText(null), EM_DASH);
  assert.equal(recorder.stateText({ state: 'recording' }), 'RECORDING');
  assert.equal(recorder.stateText({ state: 'denied' }), 'ACCESS DENIED');
  assert.match(recorder.inputText(null), new RegExp(EM_DASH));
  assert.equal(recorder.inputText({ channels: 1, inputs: 2 }), 'MONO  2 IN');
  assert.equal(recorder.phantomUsable(null), false);
  assert.equal(recorder.phantomUsable({}), false);
  assert.equal(recorder.phantomUsable({ phantomSupported: false }), false);
  assert.equal(recorder.phantomUsable({ phantomSupported: true }), true);
});

test('linkStatus follows the connection state table', () => {
  assert.deepEqual(linkStatus(null), { text: `${EM_DASH} no link data`, state: 'off' });
  assert.deepEqual(linkStatus({}), { text: `${EM_DASH} no link data`, state: 'off' });
  assert.equal(linkStatus({ link: 'connecting' }).state, 'warn');
  assert.equal(linkStatus({ link: 'disconnected' }).state, 'off');
  assert.equal(linkStatus({ link: 'standalone' }).state, 'off');
  assert.deepEqual(linkStatus({ link: 'connected', engine: 'running' }), { text: 'Connected, ready', state: 'on' });
  assert.equal(linkStatus({ link: 'connected', engine: 'suspended' }).state, 'warn');
  assert.equal(linkStatus({ link: 'disconnected', engine: 'suspended' }).state, 'off');
});

test('generic spec shows the leading descriptor params of every kind and validates', () => {
  for (const [kind, d] of Object.entries(DEVICE_KINDS)) {
    const sp = generic.genericSpec({ id: `${kind}-g`, kind, params: {} }, d);
    assert.ok(normalizeSpec(sp), kind);
    const ids = new Set(specParams(sp));
    // the fallback face is capped per unit height (4 / 7 / 12 controls); it must show the first ones in descriptor order
    const room = d.units === 1 ? 4 : d.units === 2 ? 7 : 12;
    for (const p of Object.keys(d.params).slice(0, room)) assert.ok(ids.has(p), `${kind}: generic front misses ${p}`);
    assert.ok([...ids].filter(i => Object.hasOwn(d.params, i)).length <= room, kind);
  }
  const unknown = generic.genericSpec({ id: 'x', kind: 'mystery' }, { kind: 'mystery', name: 'Mystery', model: 'M-0', units: 1, role: 'utility', ports: [], params: {} });
  assert.ok(normalizeSpec(unknown));
});

test('controls with no audio behind them are declared disabled with a reason', () => {
  const item = (mod, kind, type, param) => mod.spec(device(kind), getKind(kind)).sections.flatMap(s => s.items).find(i => i.type === type && i.param === param);
  assert.match(item(recorder, 'recorder', 'knob', 'monitor').disabled, /monitoring/i);
  assert.match(item(bridge, 'bridge', 'knob', 'hp-level').disabled, /headphone/i);
  for (const [mod, kind] of [[recorder, 'recorder'], [bridge, 'bridge']]) assert.match(item(mod, kind, 'jack', 'headphone').title, /no feed/i, kind);
  assert.equal(item(recorder, 'recorder', 'knob', 'input-gain').disabled, undefined);
  assert.equal(item(bridge, 'bridge', 'knob', 'level').disabled, undefined);
});
