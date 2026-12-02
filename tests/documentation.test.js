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
