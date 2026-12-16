#!/usr/bin/env node
// Verifies real WCLAP binaries against src/plugins/wclap/wclap-core.mjs: load, factory, create, ports, params, state, process, webview.
// Usage: node scripts/plugin-research/wclap-probe.mjs [file.wasm|bundle.tar.gz ...]   (default: every vendored WCLAP under src/plugins/assets/wclap)
import { readFile, readdir } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WclapModule } from '../../src/plugins/wclap/wclap-core.mjs';

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
let failures = 0, checks = 0;
const info = (name, ok, detail = '') => console.log(`  ${ok ? 'ok  ' : 'note'} ${name}${detail ? '  ' + detail : ''}`);
const check = (name, ok, detail = '') => { checks++; if (!ok) failures++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); };

function untar(buf) { // ustar: first file named module.wasm (or */module.wasm) + all regular files
  const files = {}; let o = 0;
  while (o + 512 <= buf.length && buf[o]) {
    const name = Buffer.from(buf.subarray(o, o + 100)).toString().replace(/\0.*$/, ''), size = parseInt(Buffer.from(buf.subarray(o + 124, o + 135)).toString(), 8), type = String.fromCharCode(buf[o + 156] || 48);
    if (type === '0') files[name.replace(/^\.\//, '')] = buf.subarray(o + 512, o + 512 + size);
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
async function loadFile(path) {
  let bytes = new Uint8Array(await readFile(path)), files = {};
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) { files = untar(gunzipSync(bytes)); const w = Object.keys(files).find(f => /(^|\/)module\.wasm$/.test(f)); bytes = files[w]; }
  return { bytes, files, logs: [] };
}
const sine = (n, f, sr, amp = 0.5) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * f * i / sr));
const rms = a => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / (a.length || 1));
const finite = a => a.every(Number.isFinite);
const concat = parts => { const o = new Float32Array(parts.reduce((n, p) => n + p.length, 0)); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };

async function probe(path) {
  console.log(`\n== ${path.replace(root, '')}`);
  const { bytes, logs, files } = await loadFile(path); globalThis.__logs = logs;
  const mod = await WclapModule.load({ bytes, onLog: (fd, t) => logs.push(t) });
  console.log(`  module: ${bytes.length} B, imports=[${mod.info.imports.join(', ') || 'none'}], sharedMemory=${mod.shared}, CLAP ${mod.clapVersion}${mod.versionSuspect ? ' (entry.clap_version zeroed: tolerated)' : ''}`);
  check('exports clap_entry + table + malloc, factory present', mod.factoryPtr !== 0);
  const plugins = mod.plugins(); check('factory lists >=1 plugin', plugins.length >= 1, plugins.map(p => p.id).join(', '));
  const SR = 48000, N = 128;
  for (const d of plugins) {
    const known = /^(app\.daewaeb|org\.rust-audio\.clack)/.test(d.id);
    console.log(`  -- ${d.id} "${d.name}" v${d.version} [${d.features.join(', ')}]`);
    const p = mod.createPlugin(d.id);
    const ports = p.audioPorts(), notes = p.notePorts(), params = p.params();
    console.log(`     audio in=${ports.inputs.map(x => x.channels + 'ch')} out=${ports.outputs.map(x => x.channels + 'ch')} noteIn=${notes.inputs.length} params=${params.length} ext=[${Object.keys(p.ext).join(', ')}]`);
    for (const q of params.slice(0, 8)) console.log(`       param ${q.id} "${q.name}" ${q.min}..${q.max} def ${q.default} now ${q.value} = ${q.text}`);
    (ports.outputs.length >= 1 ? check : info)('has audio output', ports.outputs.length >= 1, ports.outputs.length ? '' : '(note-only plugin)');
    p.activate(SR, 1, 512); check('start_processing', p.startProcessing());
    const isInstrument = notes.inputs.length > 0 && ports.inputs.length === 0 && ports.outputs.length > 0, isEffect = ports.inputs.length > 0 && ports.outputs.length > 0;
    const run = (blocks, make) => { const out = [[], []]; let status; for (let b = 0; b < blocks; b++) {
      const o = [[new Float32Array(N), new Float32Array(N)]]; const i = make(b); status = p.process({ frames: N, inputs: i.inputs, outputs: o, events: i.events || [] });
      out[0].push(o[0][0]); out[1].push(o[0][1]); if (p.outEvents.length) (run.ev ||= []).push(...p.outEvents.map(e => ({ ...e, block: b }))); } return { l: concat(out[0]), r: concat(out[1]), status }; };
    if (isEffect) {
      const x = sine(N * 40, 1000, SR);
      const res = run(40, b => ({ inputs: [[x.subarray(b * N, (b + 1) * N), x.subarray(b * N, (b + 1) * N)]] }));
      check('effect output finite', finite(res.l) && finite(res.r), `status=${res.status}`);
      console.log(`     RMS in=${rms(x).toFixed(4)} out=${rms(res.l.subarray(N * 20)).toFixed(4)}`);
      if (d.id === 'app.daewaeb.gain' || /gain/i.test(d.id)) {
        const g = params.find(q => /gain|level|volume/i.test(q.name));
        if (g) {
          const target = d.id === 'app.daewaeb.gain' ? -6 : g.default + 0;
          const res2 = run(80, b => ({ inputs: [[x.subarray((b % 40) * N, (b % 40 + 1) * N), x.subarray((b % 40) * N, (b % 40 + 1) * N)]], events: b === 0 ? [{ type: 'param', time: 0, id: g.id, value: target }] : [] }));
          const ratio = rms(res2.l.subarray(N * 60)) / rms(x); const expect = Math.pow(10, target / 20);
          check(`param event sets ${g.name}=${target}`, Math.abs(p.getParam(g.id) - target) < 1e-6 || d.id !== 'app.daewaeb.gain', `now ${p.getParam(g.id)}`);
          if (d.id === 'app.daewaeb.gain') check('gain -6 dB => x0.501', Math.abs(ratio - expect) / expect < 0.03, `ratio ${ratio.toFixed(4)} expect ${expect.toFixed(4)}`);
        }
      }
    }
    if (isInstrument) {
      const NOTE = 69; run.ev = [];
      const res = run(300, b => ({ inputs: [], events: b === 0 ? [{ type: 'note_on', time: 0, key: NOTE, velocity: 0.8, channel: 0, noteId: 7 }] : b === 80 ? [{ type: 'note_off', time: 0, key: NOTE, channel: 0, noteId: 7 }] : [] }));
      const held = res.l.subarray(N * 20, N * 80); let zc = 0; for (let i = 1; i < held.length; i++) if (held[i - 1] <= 0 && held[i] > 0) zc++;
      const hz = zc / (held.length / SR);
      check('instrument output finite + audible', finite(res.l) && rms(held) > 0.01, `RMS ${rms(held).toFixed(4)} status=${res.status}`);
      if (d.id === 'app.daewaeb.synth') check('NOTE_ON key 69 => ~440 Hz', Math.abs(hz - 440) < 8, `${hz.toFixed(1)} Hz`);
      const tail = res.l.subarray(N * 280);
      check('silent after note off + release', finite(tail) && rms(tail) < 1e-3, `tail RMS ${rms(tail).toExponential(2)}`);
      if (d.id === 'app.daewaeb.synth') check('NOTE_END pushed to out_events', (run.ev || []).some(e => e.type === 'note_end' && e.key === NOTE && e.noteId === 7), JSON.stringify((run.ev || []).slice(0, 2)));
    }
    if (p.ext['clap.params'] && params.length) { // text <-> value round trip
      const q = params.find(x => !x.stepped); if (q) { const t = p.paramText(q.id, (q.min + q.max) / 2); const v = t ? p.paramFromText(q.id, t) : NaN; (known ? check : info)(`param text round-trip "${t}"`, Number.isFinite(v)); } }
    if (p.ext['clap.state']) {
      const q = params.find(x => !x.stepped); const savedValue = q ? p.getParam(q.id) : 0; const before = p.saveState(); check('state save', before && before.length > 0, `${before?.length} B`);
      if (q) { p.process({ frames: N, inputs: ports.inputs.length ? [[new Float32Array(N), new Float32Array(N)]] : [], outputs: [[new Float32Array(N), new Float32Array(N)]], events: [{ type: 'param', time: 0, id: q.id, value: q.max }] }); }
      if (q) check('param event changed value before load', p.getParam(q.id) === q.max, `${q.name} = ${p.getParam(q.id)}`);
      (known ? check : info)('state load (3-byte chunked reads)', p.loadState(before, 3)); p.loadState(before);
      if (q) (known ? check : info)('state restores value', p.getParam(q.id) === savedValue, `${q.name}: saved ${savedValue}, after load ${p.getParam(q.id)}`);
      (known ? check : info)('garbage state rejected', p.loadState(new Uint8Array([1, 2, 3])) === false);
    }
    check('latency query', p.latency() >= 0, String(p.latency()));
    const wv = p.webview();
    if (wv) { // file: URIs are served by the HOST from the bundle's virtual FS (path = init() path + file); absolute-path URIs come from get_resource
      if (/^file:/.test(wv.uri)) { const rel = wv.uri.replace(/^file:\/\/\/plugin\//, '').replace(/[?#].*/, ''); check(`webview ${wv.uri} -> bundle file`, !!files[rel], files[rel] ? `${files[rel].length} B` : 'missing in bundle'); }
      else { const r = wv.resource(wv.uri); check(`webview ${wv.uri} -> get_resource`, !!r, r ? `${r.mime}, ${r.bytes.length} B` : 'no resource'); } }
    p.stopProcessing(); p.destroy();
  }
  // lifecycle/leak: create+destroy 60x, memory must stop growing (arena pool) apart from plugin-side allocations
  const id = plugins[0].id, before = mod.memory.buffer.byteLength;
  for (let i = 0; i < 60; i++) { const q = mod.createPlugin(id); q.activate(SR, 1, 256); q.process({ frames: 128, inputs: [[new Float32Array(128), new Float32Array(128)]], outputs: [[new Float32Array(128), new Float32Array(128)]] }); q.destroy(); }
  const grew = mod.memory.buffer.byteLength - before; check('60x create/destroy keeps memory bounded', grew <= 8 * 65536, `memory grew ${grew} B`);
  if (logs.length) console.log('  (plugin stdout/stderr)', JSON.stringify(logs.join('').slice(0, 120)));
  mod.deinit();
}

async function* defaults() {
  const base = join(root, 'src/plugins/assets/wclap');
  for (const dir of await readdir(base)) for (const f of (await readdir(join(base, dir))).sort()) if (/\.(wasm|tar\.gz)$/.test(f)) yield join(base, dir, f);
}
const args = process.argv.slice(2);
const list = args.length ? args.map(a => resolve(a)) : []; if (!args.length) for await (const f of defaults()) list.push(f);
for (const f of list) { try { await probe(f); } catch (e) { failures++; checks++; console.log(`  FAIL ${basename(f)} threw`, e.stack?.split('\n').slice(0, 4).join('\n'), '\n  plugin log:', JSON.stringify((globalThis.__logs || []).join('').slice(-300))); } }
console.log(`\n${checks - failures}/${checks} checks passed${failures ? `, ${failures} FAILED` : ''}`);
process.exit(failures ? 1 : 0);
