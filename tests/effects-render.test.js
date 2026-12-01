import test from 'node:test';
import assert from 'node:assert/strict';
import { activeEffects, renderEffectsWav } from '../src/core/effects-render.js';

const device = (id, kind, params, bypassed = false) => ({ id, kind, params, bypassed });
const delay = device('d', 'delay', {time:50, feedback:0, width:1, mix:1});
const eq = device('e', 'eq', {low:0, mid:0, high:0});
const host = device('h', 'wam', {});
const layout = {version:1, devices:[eq,delay,host], chain:['d','h','e']};

test('effects render follows routing order rather than rack order and skips hosts and bypass', () => {
  assert.deepEqual(activeEffects(layout).map(x => x.id), ['d','e']);
  assert.deepEqual(activeEffects({...layout, devices:[{...eq,bypassed:true},delay,host]}).map(x => x.id), ['d']);
  assert.throws(() => activeEffects({...layout, chain:['d','d','e']}));
  assert.throws(() => activeEffects({...layout, devices:[eq,{...delay,params:{...delay.params,feedback:1}},host]}));
});
test('effects render validates bounded file before allocating native DSP', async () => {
  await assert.rejects(renderEffectsWav({size:17*1024*1024,arrayBuffer(){assert.fail('oversize read');}},layout), /size|16 MiB/);
  await assert.rejects(renderEffectsWav(new Blob([new Uint8Array(44)]),layout), /RIFF/);
});
test('fully bypassed rack preserves original WAV bytes including positive PCM', async () => {
  const bytes = new ArrayBuffer(46), v = new DataView(bytes);
  const tag = (o,s) => [...s].forEach((c,i) => v.setUint8(o+i,c.charCodeAt(0)));
  tag(0,'RIFF'); v.setUint32(4,38,true); tag(8,'WAVE'); tag(12,'fmt ');
  v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,1,true);
  v.setUint32(24,8000,true); v.setUint32(28,16000,true); v.setUint16(32,2,true); v.setUint16(34,16,true);
  tag(36,'data'); v.setUint32(40,2,true); v.setInt16(44,16384,true);
  const result = await renderEffectsWav(new Blob([bytes]), {version:1,devices:[host],chain:['h']});
  assert.equal(result.count,0);
  assert.deepEqual(await result.processed.arrayBuffer(), bytes);
});
