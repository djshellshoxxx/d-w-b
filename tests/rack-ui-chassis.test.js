// Pure helpers of the rack chassis (the DOM part is covered by scripts/rack-ui-qa.py). MIT licence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { samePlugin, FlipTracker } from '../src/rack/ui/chassis.js';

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

test('FlipTracker: telling a unit twice to flip, or removing it mid-flip, cannot leave the rack flipping forever', () => {
  const flips = new FlipTracker();
  assert.equal(flips.active, false);
  flips.begin('eq');
  flips.begin('eq'); // the chassis is updated several times per frame with the same state
  flips.begin('comp');
  assert.equal(flips.active, true);
  flips.end('eq');
  assert.equal(flips.active, true, 'comp is still flipping');
  flips.end('comp');
  assert.equal(flips.active, false, 'a counter would still read 1 here and the cable layer would stay invisible');
  flips.begin('delay');
  flips.end('delay'); // removed while flipping
  flips.end('delay'); // ended twice (timer and transitionend)
  assert.equal(flips.active, false);
});
