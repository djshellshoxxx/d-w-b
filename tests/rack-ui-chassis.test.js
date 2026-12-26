// Pure helpers of the rack chassis (the DOM part is covered by scripts/rack-ui-qa.py). MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { samePlugin, knobEdit } from '../src/rack/ui/chassis.js';

const plugin = (extra = {}) => ({ adapter: 'wclap', pluginId: 'reverb', version: '1.0.0', assetSha256: 'a'.repeat(64), ...extra });

test('samePlugin: a stored state change is not a different plugin (the host face must not be rebuilt)', () => {
  assert.equal(samePlugin(plugin(), plugin()), true);
  assert.equal(samePlugin(plugin({ state: 'AAAA' }), plugin({ state: 'BBBB' })), true, 'state blob changed');
  assert.equal(samePlugin(plugin(), plugin({ state: 'AAAA' })), true, 'state appeared');
  assert.equal(samePlugin(plugin({ state: 'AAAA' }), plugin()), true, 'state removed');
  const same = plugin();
  assert.equal(samePlugin(same, same), true);
});

test('samePlugin: another plugin, version or binary, or a load/unload, rebuilds the face', () => {
  assert.equal(samePlugin(plugin(), plugin({ pluginId: 'delay' })), false);
  assert.equal(samePlugin(plugin(), plugin({ version: '1.0.1' })), false);
  assert.equal(samePlugin(plugin(), plugin({ assetSha256: 'b'.repeat(64) })), false);
  assert.equal(samePlugin(undefined, plugin()), false, 'plugin loaded');
  assert.equal(samePlugin(plugin(), undefined), false, 'plugin unloaded');
  assert.equal(samePlugin(null, plugin()), false);
  assert.equal(samePlugin(undefined, undefined), true, 'no plugin on either side');
});

test('knobEdit: knob edits coalesce per control and only within one gesture', () => {
  assert.deepEqual(knobEdit('eq', 'low'), { coalesce: 'param:eq:low', coalesceMs: 600 });
});
