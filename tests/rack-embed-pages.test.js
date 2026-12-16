// Static checks that every tool page carries the embed hooks exactly once and that embed.css cannot affect a
// page opened without ?embed=1. Real-browser verification lives in the QA scripts, not here. MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EMBED_BOOT_SNIPPET, cleanTool } from '../src/rack/embed.js';

const root = new URL('../', import.meta.url);
const PAGES = {
  'piano-roll': 'Piano Roll', mixer: 'Mixer', arranger: 'Arranger', 'audio-editor': 'Audio editor',
  recorder: 'Recorder', instruments: 'Instruments', effects: 'Effects rack', export: 'Export'
};

const count = (text, needle) => text.split(needle).length - 1;

for (const [tool, title] of Object.entries(PAGES)) {
  test(`${tool}/index.html has the embed stylesheet, boot snippet and initEmbed call in <head>, once`, async () => {
    const html = await readFile(new URL(`${tool}/index.html`, root), 'utf8');
    const head = html.slice(html.indexOf('<head'), html.indexOf('</head>'));
    assert.equal(cleanTool(tool), tool, 'tool id is a valid embed id');
    assert.equal(count(head, '<link rel="stylesheet" href="../src/rack/embed.css">'), 1);
    assert.equal(count(head, `<script>${EMBED_BOOT_SNIPPET}</script>`), 1);
    assert.equal(count(head, `initEmbed({ tool: '${tool}', title: '${title}' })`), 1);
    assert.equal(count(head, "import { initEmbed } from '../src/rack/embed.js'"), 1);
    assert.equal(count(html, 'dwb-embed'), 1, 'only the boot snippet names the class');
    // The class must exist before first paint: after every other stylesheet, before the body.
    const lastSheet = Math.max(...[...head.matchAll(/<link rel="stylesheet" href="[^"]+">/g)].map(match => match.index));
    assert.ok(head.indexOf(`<script>${EMBED_BOOT_SNIPPET}</script>`) > lastSheet - 1);
    assert.ok(head.indexOf('embed.css') >= lastSheet - 1, 'embed.css is the last stylesheet');
    assert.equal(count(html, 'src/rack/embed'), 2, 'exactly the stylesheet and the module import');
  });
}

test('embed.css scopes every selector to html.dwb-embed', async () => {
  const css = (await readFile(new URL('src/rack/embed.css', root), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [];
  let depth = 0;
  let buffer = '';
  const atRules = [];
  for (const char of css) {
    if (char === '{') {
      const head = buffer.trim();
      if (head.startsWith('@')) atRules.push(head); else selectors.push(...head.split(',').map(part => part.trim()));
      buffer = '';
      depth++;
    } else if (char === '}') { depth--; buffer = ''; } else if (char === ';') buffer = '';
    else buffer += char;
  }
  assert.equal(depth, 0);
  assert.ok(selectors.length >= 15);
  for (const selector of selectors) assert.match(selector, /^html\.dwb-embed\b/, selector);
  assert.deepEqual(atRules, ['@media (prefers-reduced-motion: reduce)']);
  assert.match(css, /100dvh/);
  assert.doesNotMatch(css, /@import|url\(|expression\(|(?<![-\w])behavior:/i);
});

test('embed.css hides chrome of every tool shape without removing the page heading from assistive technology', async () => {
  const css = await readFile(new URL('src/rack/embed.css', root), 'utf8');
  for (const chrome of ['.tool-topbar', '.tool-footer', '.cdl-network', '.effects-footer', '.skip-link', '.effects-shell > .topbar']) {
    assert.match(css, new RegExp(`html\\.dwb-embed ${chrome.replace(/[.>]/g, '\\$&')}`), chrome);
  }
  assert.match(css, /display: none !important/);
  assert.match(css, /clip: rect\(0, 0, 0, 0\)/);
  // Headings are visually hidden, never display:none.
  const headingRule = css.slice(css.indexOf('.tool-heading > :not(.tool-connection)'), css.indexOf('}', css.indexOf('.tool-heading > :not(.tool-connection)')));
  assert.doesNotMatch(headingRule, /display:\s*none/);
  assert.match(css, /\.tool-connection/);
});
