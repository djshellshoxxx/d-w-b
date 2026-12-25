import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const rawMain = 'https://raw.githubusercontent.com/djshellshoxxx/d-w-b/main/';
const githubMain = 'https://github.com/djshellshoxxx/d-w-b/blob/main/';
const wiki = new URL('docs/wiki/', root);

test('README and Wiki guide links and screenshot files resolve in the checkout', async () => {
  const pages = (await readdir(wiki)).filter(name => name.endsWith('.md'));
  const documents = [new URL('README.md', root), ...pages.map(name => new URL(name, wiki))];
  for (const document of documents) {
    const markdown = await readFile(document, 'utf8');
    for (const [, source] of markdown.matchAll(/\]\(([^\s)]+)\)/g)) {
      let url = new URL(source, document);
      for (const prefix of [rawMain, githubMain]) {
        if (url.href.startsWith(prefix)) url = new URL(url.href.slice(prefix.length), root);
      }
      if (url.protocol !== 'file:') continue;
      url.hash = '';
      assert.ok((await stat(url)).isFile(), `Missing file in ${document.pathname}: ${source}`);
      if (url.pathname.endsWith('.png')) {
        const png = await readFile(url);
        assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        assert.equal(png.toString('ascii', 12, 16), 'IHDR');
        assert.ok(png.readUInt32BE(16) && png.readUInt32BE(20), `Empty screenshot: ${source}`);
      }
    }
  }
});

test('documentation screenshots are real images within the size budget and each one is used', async () => {
  const assets = new URL('docs/assets/', root);
  const names = (await readdir(assets)).filter(name => /\.(png|webp)$/.test(name));
  assert.ok(names.length >= 7, `expected the rack and tool screenshots, found ${names.length}`);
  for (const name of names) {
    const bytes = await readFile(new URL(name, assets));
    assert.ok(bytes.length <= 250_000, `${name} is ${bytes.length} bytes, over the 250 KB budget`);
    if (name.endsWith('.png')) {
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${name} is not a PNG`);
      assert.ok(bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0, `${name} is empty`);
    } else {
      assert.equal(bytes.toString('ascii', 0, 4), 'RIFF', `${name} is not a RIFF file`);
      assert.equal(bytes.toString('ascii', 8, 12), 'WEBP', `${name} is not a WebP`);
      assert.equal(bytes.toString('ascii', 12, 16), 'VP8 ', `${name} should be a lossy WebP (what scripts/capture-docs.py writes)`);
      assert.ok((bytes.readUInt16LE(26) & 0x3fff) > 0 && (bytes.readUInt16LE(28) & 0x3fff) > 0, `${name} is empty`);
    }
  }
  const documents = [new URL('README.md', root)];
  for (const dir of [new URL('docs/', root), wiki]) {
    for (const name of await readdir(dir)) if (name.endsWith('.md')) documents.push(new URL(name, dir));
  }
  const bodies = new Map(await Promise.all(documents.map(async url => [url, await readFile(url, 'utf8')])));
  const text = [...bodies.values()].join('\n');
  for (const name of names) assert.ok(text.includes(`assets/${name}`), `docs/assets/${name} is not referenced from README.md or the docs`);
  // Every local image link of the README and the docs resolves (the wiki's links use raw.githubusercontent.com URLs, checked above).
  for (const [document, body] of bodies) {
    for (const [, link] of body.matchAll(/!\[[^\]]*\]\(([^\s)]+)\)/g)) {
      if (/^https?:/.test(link)) continue;
      assert.ok((await stat(new URL(link, document))).isFile(), `Missing image in ${document.pathname}: ${link}`);
    }
  }
});
