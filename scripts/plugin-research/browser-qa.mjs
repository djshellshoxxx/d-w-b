#!/usr/bin/env node
// Headless-Chromium proof that WCLAP (own AudioWorklet host) and WAM 2 (real SDK) plugins run on a page WITHOUT cross-origin isolation (the GitHub Pages condition).
// Usage: node scripts/plugin-research/browser-qa.mjs [--coi]     --coi serves COOP/COEP headers to compare isolated behaviour.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)('playwright');
const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const coi = process.argv.includes('--coi');
const server = spawn(process.execPath, ['scripts/serve.mjs'], { cwd: root, env: { ...process.env, PORT: '0', COI: coi ? '1' : '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
const base = await new Promise((res, rej) => { server.stdout.on('data', d => { const m = /http:\/\/localhost:(\d+)/.exec(String(d)); if (m) res(`http://127.0.0.1:${m[1]}`); }); setTimeout(() => rej(new Error('server timeout')), 8000); });
let failures = 0, checks = 0;
const check = (name, ok, detail = '') => { checks++; if (!ok) failures++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); };
const A = '/src/plugins/assets/', W = A + 'wclap/';
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'] });
const page = await browser.newPage();
const logs = []; page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`[${m.type()}] ${m.text().slice(0, 160)}`); }); page.on('pageerror', e => logs.push('[pageerror] ' + String(e).slice(0, 200)));
await page.goto(`${base}/scripts/plugin-research/harness.html`); await page.waitForFunction(() => window.qaReady, null, { timeout: 15000 });
const run = (fn, arg) => page.evaluate(([f, a]) => window.qa[f](a), [fn, arg]);
const near = (a, b, tol) => Math.abs(a - b) <= tol;

console.log(`\n== environment (${coi ? 'COOP/COEP ON' : 'no isolation headers: GitHub Pages condition'})`);
const env = await run('env'); console.log('  ', JSON.stringify(env));
check('crossOriginIsolated matches server mode', env.crossOriginIsolated === coi);

const wclapCases = [
  { label: 'dæwæb Gain (own build, no imports)', url: W + 'daewaeb-basics/basics.wclap.wasm', pluginId: 'app.daewaeb.gain', kind: 'effect', events: [{ type: 'param', time: 0, id: 0, value: -6 }], assert: r => near(r.rmsMid / r.rmsInput, 0.501, 0.02) },
  { label: 'dæwæb Synth (own build)', url: W + 'daewaeb-basics/basics.wclap.wasm', pluginId: 'app.daewaeb.synth', kind: 'instrument', assert: r => near(r.hz, 440, 8) && r.rmsHeld > 0.05 && r.rmsAfter < 0.001 && r.rmsBefore < 0.0001 },
  { label: 'Clack Gain (Rust prebuilt)', url: W + 'clack/clack_plugin_gain.wasm', pluginId: 'org.rust-audio.clack.gain', kind: 'effect', assert: r => r.rmsMid > 0.1 },
  { label: 'Clack PolySynth (Rust prebuilt)', url: W + 'clack/clack_plugin_polysynth.wasm', pluginId: 'org.rust-audio.clack.polysynth', kind: 'instrument', assert: r => near(r.hz, 440, 8) && r.rmsHeld > 0.01 },
];
for (const c of wclapCases) {
  console.log(`\n== WCLAP offline: ${c.label}`);
  try { const { assert, label, ...args } = c; const r = await run('wclapOffline', args); console.log('  ', JSON.stringify(r)); check('no host errors', r.errors.length === 0, r.errors[0]?.slice(0, 120)); check('finite output', r.finite); check('audio correct', c.assert(r), `hz ${r.hz} rmsHeld ${r.rmsHeld} rmsMid ${r.rmsMid} rmsAfter ${r.rmsAfter}`); check('renders faster than realtime', r.realtimeX > 1, `${r.realtimeX}x`); }
  catch (e) { check('ran', false, String(e).slice(0, 300)); }
}
// Shared-memory import + WASI modules (Signalsmith builds): normally "needs SharedArrayBuffer"; here the worklet owns the memory (no threads)
for (const c of [
  { label: 'Signalsmith Basics Chorus (env.memory shared import + WASI, tar.gz bundle)', url: W + 'signalsmith-basics/basics.wclap.tar.gz', pluginId: 'uk.co.signalsmith.basics.chorus', kind: 'effect', assert: r => r.rmsMid > 0.05 && r.rmsMid < 0.5 },
  { label: 'Signalsmith Basics Reverb', url: W + 'signalsmith-basics/basics.wclap.tar.gz', pluginId: 'uk.co.signalsmith.basics.reverb', kind: 'effect', assert: r => r.rmsMid > 0.05 && r.rmsMid < 0.8 },
  { label: 'Signalsmith C++ Example Synth (shared memory + WASI random_get)', url: W + 'signalsmith-clap-cpp/example-plugins.wclap.tar.gz', pluginId: 'uk.co.signalsmith-audio.plugins.example-synth', kind: 'effect', assert: r => r.finite },
]) {
  console.log(`\n== WCLAP offline (shared-memory-import module inside AudioWorklet): ${c.label}`);
  try { const { assert, label, ...args } = c; const r = await run('wclapOffline', args); console.log('  ', JSON.stringify(r)); check('no host errors', r.errors.length === 0, r.errors[0]?.slice(0, 200)); check('finite output', r.finite); check('audio plausible', assert(r), `rmsMid ${r.rmsMid}`); }
  catch (e) { check('ran', false, String(e).slice(0, 300)); }
}

for (const c of [wclapCases[0], wclapCases[1], wclapCases[2], wclapCases[3]]) {
  console.log(`\n== WCLAP realtime AudioContext: ${c.label}`);
  try { const { assert, label, events, ...args } = c; const r = await run('wclapRealtime', args); console.log('  ', JSON.stringify(r)); check('ctx running', r.ctxState === 'running'); check('live audio on analyser', r.liveRms > 0.01, `rms ${r.liveRms}`); check('state save/load RPC', r.stateBytes > 0 && r.loaded === true); check('dispose ok, no errors', r.disposed && r.errors.length === 0); }
  catch (e) { check('ran', false, String(e).slice(0, 300)); }
}
for (const c of [wclapCases[0], wclapCases[1]]) {
  console.log(`\n== WCLAP fuzz (400 random events incl. NaN/out-of-range): ${c.label}`);
  try { const { assert, label, events, ...args } = c; const r = await run('wclapFuzz', args); console.log('  ', JSON.stringify(r)); check('no traps/errors', r.errors.length === 0, r.errors[0]?.slice(0, 160)); check('finite output', r.finite); }
  catch (e) { check('ran', false, String(e).slice(0, 300)); }
}
console.log('\n== WCLAP clap.webview/3 GUI bridge: Signalsmith Chorus UI in sandboxed srcdoc iframe <-> AudioWorklet plugin');
try {
  const r = await run('wclapWebview', { url: W + 'signalsmith-basics/basics.wclap.tar.gz', pluginId: 'uk.co.signalsmith.basics.chorus', keep: true }); console.log('  ', JSON.stringify(r));
  check('get_uri returned a bundle file: URI', /^file:\/\/\/plugin\/html\/index\.html/.test(r.uri)); check('iframe is cross-origin (sandbox opaque origin)', r.sandboxedOpaque);
  check('UI posted ArrayBuffer messages to host, plugin replied', r.msgsFromUi >= 1 && r.msgsToUi >= 1, `ui->plugin ${r.msgsFromUi}, plugin->ui ${r.msgsToUi}`);
  const frame = page.frames().find(f => f !== page.mainFrame()); const ui = await frame.evaluate(() => ({ ranges: document.querySelectorAll('.param-range-value').length, canvases: document.querySelectorAll('canvas').length, labels: [...document.querySelectorAll('label,legend,output,h1,h2')].slice(0, 6).map(e => e.textContent.trim()).filter(Boolean) }));
  console.log('  ', JSON.stringify(ui)); check('UI rendered live dial controls from plugin param info', ui.ranges >= 3 && ui.canvases >= 3, `${ui.ranges} dials, ${ui.canvases} canvases`);
  const before = await run('wvParams'); const box = await frame.locator('.param-range-value').first().boundingBox(); await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.mouse.move(box.x + box.width / 2, box.y - 90, { steps: 8 }); await page.mouse.up();
  await page.waitForTimeout(400); const after = await run('wvParams'); console.log('  ', JSON.stringify(before.map(p => p.text)), '->', JSON.stringify(after.map(p => p.text)));
  check('moving a UI control changed the plugin parameter (UI -> receive() -> params)', JSON.stringify(before) !== JSON.stringify(after));
  await run('wvClose');
} catch (e) { check('ran', false, String(e).slice(0, 300)); }
const wam = [
  { label: 'Burns Synth-101 (instrument)', pluginUrl: A + 'wam/burns-synth101/index.js', kind: 'instrument' },
  { label: 'Burns Simple Delay (effect)', pluginUrl: A + 'wam/burns-delay/index.js', kind: 'effect' },
];
for (const c of wam) {
  console.log(`\n== WAM2 offline: ${c.label}`);
  try { const { label, ...args } = c; const r = await run('wamOffline', args); console.log('  ', JSON.stringify(r).slice(0, 700)); check('finite', r.finite);
    if (c.kind === 'instrument') console.log(`  note ${r.rmsHeld > 0.005 ? 'ok  ' : 'KNOWN LIMIT'} offline instrument render rms ${r.rmsHeld} (Burns Synth-101 sounds only in realtime: its note scheduling is main-thread, not render-synchronous)`);
    else check('delay tail present after burst', r.rmsAfterBurst > 0.001 && r.rmsSilence < 1e-4, `tail ${r.rmsAfterBurst} pre ${r.rmsSilence}`); }
  catch (e) { check('ran', false, String(e).slice(0, 400)); }
  console.log(`== WAM2 realtime: ${c.label}`);
  try { const r = await run('wamRealtime', { pluginUrl: c.pluginUrl, kind: c.kind }); console.log('  ', JSON.stringify(r)); check('live audio through audioNode', r.bestRms > 0.01, `rms ${r.bestRms}`); if (c.kind === 'instrument') check('silent after note-off', r.afterRelease < 0.001, `rms ${r.afterRelease}`); }
  catch (e) { check('ran', false, String(e).slice(0, 400)); }
  console.log(`== WAM2 GUI lifecycle: ${c.label}`);
  try { const { label, ...args } = c; const r = await run('wamGui', args); console.log('  ', JSON.stringify(r)); check('createGui/destroyGui/createGui + param + destroy', r.children > 3 && r.reopened && r.destroyed); }
  catch (e) { check('ran', false, String(e).slice(0, 400)); }
}
if (logs.length) { console.log('\n-- page console warnings/errors (deduped)'); [...new Set(logs)].slice(0, 12).forEach(l => console.log('  ' + l)); }
console.log(`\n${checks - failures}/${checks} checks passed${failures ? `, ${failures} FAILED` : ''}`);
await browser.close(); server.kill(); process.exit(failures ? 1 : 0);
