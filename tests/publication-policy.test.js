import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const workflow = readFileSync(new URL('../.github/workflows/qualification.yml', import.meta.url), 'utf8');

test('Pages artifact and deployment require an explicit manual main publication', () => {
  const upload = workflow.match(/      - name: Upload the tested Pages artifact\n        if: (.+)/)?.[1];
  const deploy = workflow.match(/  pages-deploy:\n(?:    [^\n]+\n)*?    if: (.+)/)?.[1];
  assert.ok(upload, 'Pages artifact upload must have a condition');
  assert.ok(deploy, 'Pages deployment must have a job condition');
  for (const [gate, expression] of [['upload', upload], ['deploy', deploy]]) {
    // The workflow uses only this common expression subset. Evaluate its actual
    // condition, so reintroducing push publication fails the event matrix.
    assert.match(expression, /^[\w.' /=!&|()]+$/);
    const permitsPublication = runInNewContext(`(github, inputs) => Boolean(${expression})`);
    for (const event_name of ['push', 'pull_request', 'workflow_dispatch', 'workflow_run', 'schedule']) {
      for (const ref of ['refs/heads/main', 'refs/heads/fix/example', 'refs/pull/58/merge', 'refs/tags/v1']) {
        for (const publish_pages of [undefined, false, true]) {
          const actual = permitsPublication({event_name, ref}, {publish_pages});
          const expected = event_name === 'workflow_dispatch' && ref === 'refs/heads/main' && publish_pages === true;
          assert.equal(actual, expected, `${gate}: ${event_name}, ${ref}, publish_pages=${publish_pages}`);
        }
      }
    }
  }
});
