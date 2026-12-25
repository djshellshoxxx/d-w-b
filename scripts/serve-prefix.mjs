// Tiny static server that mounts the repository under a URL prefix (default
// /d-w-b/), the way GitHub Pages serves a project site. Used by plugin-qa.py to
// prove nothing in src/plugins assumes a root-relative URL.
//
//   PORT=0 PREFIX=/d-w-b/ COI=1 node scripts/serve-prefix.mjs
//
// Anything outside the prefix is a 404 (that is the point). COI=1 adds the
// cross-origin-isolation headers; the default matches GitHub Pages (none).
// A Pages-like "git archive" allowlist is applied: only what the qualification
// workflow ships is served (index.html, src/, routes/, LICENSE, .nojekyll, the
// bridge/ rack page and every tool route: studio, piano-roll, mixer, audio-editor,
// effects, arranger, export, instruments, recorder).
// Optional OVERLAY=dir:/abs/dir maps URL paths under a prefix to another
// directory (used to serve tampered plugin copies). MIT.
import http from 'node:http';
import { readFile, stat, realpath } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const prefix = (() => { let p = process.env.PREFIX || '/d-w-b/'; if (!p.startsWith('/')) p = '/' + p; if (!p.endsWith('/')) p += '/'; return p; })();
const port = Number(process.env.PORT || 4174);
// Mirrors the "git archive" of .github/workflows/qualification.yml: the rack routes and the tool pages ship with src/.
const SHIPPED = ['index.html', 'src', 'routes', 'LICENSE', 'THIRD-PARTY-NOTICES.md', '.nojekyll', 'bridge', 'studio', 'piano-roll', 'mixer', 'audio-editor', 'effects', 'arranger', 'export', 'instruments', 'recorder'];
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.gz': 'application/gzip' };
const isolation = process.env.COI === '1' ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' } : {};
const extra = new Map(); // urlPrefix (relative to the mount) -> directory
for (const spec of String(process.env.OVERLAY || '').split(';').filter(Boolean)) {
  const at = spec.indexOf(':');
  if (at > 0) extra.set(spec.slice(0, at), resolve(spec.slice(at + 1)));
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end('Method not allowed.'); return; }
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (!pathname.startsWith(prefix)) throw new Error('outside the mount');
    const rel = pathname.slice(prefix.length);
    if (rel.split('/').some(part => part.startsWith('.') && part !== '.nojekyll')) throw new Error('hidden');
    let base = root;
    let sub = rel;
    for (const [urlPrefix, dir] of extra) {
      if (rel === urlPrefix || rel.startsWith(urlPrefix + '/')) { base = dir; sub = rel.slice(urlPrefix.length).replace(/^\//, ''); break; }
    }
    if (base === root && sub !== '' && !SHIPPED.some(name => sub === name || sub.startsWith(name + '/'))) throw new Error('not shipped');
    let file = resolve(base, './' + sub);
    if (file !== base && !file.startsWith(base + sep)) throw new Error('escape');
    if ((await stat(file)).isDirectory()) file = resolve(file, 'index.html');
    const actualRoot = await realpath(base);
    const actualFile = await realpath(file);
    if (actualFile !== actualRoot && !actualFile.startsWith(actualRoot + sep)) throw new Error('symlink escape');
    const data = await readFile(actualFile);
    res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...isolation });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found.');
  }
});
server.listen(port, '127.0.0.1', () => console.log(`prefix server ready: http://localhost:${server.address().port}${prefix}`));
