#!/usr/bin/env node
// Proves the GitHub Pages isolation fallback: gzuidhof/coi-serviceworker (pinned commit, sha256-checked) served from a /d-w-b/ prefix with NO COOP/COEP
// headers turns a page crossOriginIsolated after its first visit. Needs network once (raw.githubusercontent.com) and Playwright (resolved like browser-qa.mjs).
// Usage: node scripts/plugin-research/coi-sw-check.mjs [path/to/coi-serviceworker.js]    (default: download the pinned copy)
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

const { chromium } = createRequire(import.meta.url)('playwright');
const COMMIT = '7b1d2a092d0d2dd2b7270b6f12f13605de26f214', SHA256 = 'e97bbac6017322d48aa54a5bc7ce473c725a4b7376ff245002e0ba71c3dcdd7e';
const url = `https://raw.githubusercontent.com/gzuidhof/coi-serviceworker/${COMMIT}/coi-serviceworker.js`;
let sw;
if (process.argv[2]) sw = await readFile(process.argv[2]);
else { const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); sw = Buffer.from(await r.arrayBuffer()); }
const digest = createHash('sha256').update(sw).digest('hex');
if (digest !== SHA256) throw new Error(`coi-serviceworker.js sha256 ${digest} != pinned ${SHA256}`);

const page = `<!doctype html><meta charset=utf-8><script src="coi-serviceworker.js"></script><body>coi
<script type="module">window.result = (async () => {
  const mem = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
  let pm; try { const mc = new MessageChannel(); const got = new Promise(r => { mc.port2.onmessage = e => r(e.data); }); mc.port1.postMessage(mem); pm = (await got) instanceof WebAssembly.Memory ? 'ok' : 'wrong type'; } catch (e) { pm = e.name; }
  return { crossOriginIsolated, sab: typeof SharedArrayBuffer, postMessageSharedMemory: pm, controlled: !!navigator.serviceWorker?.controller };
})();</script>`;
const routes = { '/d-w-b/': ['text/html', Buffer.from(page)], '/d-w-b/index.html': ['text/html', Buffer.from(page)], '/d-w-b/coi-serviceworker.js': ['text/javascript', sw] };
const server = http.createServer((q, r) => { const hit = routes[q.url.split('?')[0]]; if (!hit) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'content-type': hit[0] }); r.end(hit[1]); }); // deliberately no COOP/COEP
await new Promise(res => server.listen(0, '127.0.0.1', res));
let failures = 0;
const check = (name, ok, detail = '') => { if (!ok) failures++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`); };
const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const p = await (await browser.newContext()).newPage(), base = `http://127.0.0.1:${server.address().port}/d-w-b/`;
  await p.goto(base);
  const t0 = Date.now();
  const isolated = await p.waitForFunction(() => crossOriginIsolated, null, { timeout: 8000 }).then(() => true, () => false);
  check('first visit becomes crossOriginIsolated by itself (SW registers, page auto-reloads)', isolated, `${Date.now() - t0} ms`);
  const r1 = await p.evaluate(() => window.result); console.log('  ', JSON.stringify(r1));
  check('SharedArrayBuffer defined', r1.sab === 'function');
  check('shared WebAssembly.Memory postMessage works', r1.postMessageSharedMemory === 'ok');
  check('page controlled by the service worker', r1.controlled === true);
  await p.reload(); const r2 = await p.evaluate(() => window.result);
  check('still isolated after a normal reload', r2.crossOriginIsolated === true);
  check('document response carries COOP same-origin (added by SW)', await p.evaluate(async () => (await fetch(location.href)).headers.get('cross-origin-opener-policy') === 'same-origin'));
} finally { await browser.close(); server.close(); }
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
