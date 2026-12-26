import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, useFakeStorage, wavFile, until, fire } from './recovery-page-rig.js';

async function loaded(t) {
  useFakeStorage(t);
  const page = await openPage('audio-editor.js');
  await until(() => /recovery ready/.test(page.text('editor-recovery-state')));
  await fire(page.$('editor-file'), 'change', { target: { files: [await wavFile()], value: '' } });
  await until(() => /recovery saved/.test(page.text('editor-recovery-state')));
  const wave = page.$('editor-wave');
  let captured = null;
  wave.getBoundingClientRect = () => ({ left: 0, width: 100, height: 100 });
  wave.setPointerCapture = id => { captured = id; };
  wave.hasPointerCapture = id => captured === id;
  wave.releasePointerCapture = id => { assert.equal(captured, id); captured = null; };
  return { page, wave, captured: () => captured };
}

for (const interrupt of ['blur', 'resize']) {
  test(`editor ${interrupt} restores the previous selection and retires late pointer events`, async t => {
    const { page, wave, captured } = await loaded(t);
    const pointer = { pointerId: 7, isPrimary: true, button: 0, pointerType: 'touch' };
    await fire(wave, 'pointerdown', { ...pointer, clientX: 25 });
    await fire(wave, 'pointermove', { ...pointer, clientX: 60 });
    assert.deepEqual([Number(page.$('editor-start').value), Number(page.$('editor-end').value)], [2000, 4800]);
    await fire(page.window, interrupt);
    assert.deepEqual([Number(page.$('editor-start').value), Number(page.$('editor-end').value)], [0, 8000]);
    assert.equal(captured(), null, 'interruption releases pointer capture');
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
      await fire(wave, type, { ...pointer, clientX: 85 });
      assert.deepEqual([Number(page.$('editor-start').value), Number(page.$('editor-end').value)], [0, 8000]);
    }
    await fire(wave, 'pointerdown', { ...pointer, clientX: 25 });
    await fire(wave, 'pointerup', { ...pointer, clientX: 60 });
    assert.deepEqual([Number(page.$('editor-start').value), Number(page.$('editor-end').value)], [2000, 4800], 'fresh gesture works');
    await fire(page.window, 'pagehide');
  });
}

test('1,000 interrupted touch gestures preserve selection, source frames and history', async t => {
  const { page, wave, captured } = await loaded(t);
  for (let n = 0; n < 1000; n++) {
    const pointer = { pointerId: n + 1, isPrimary: true, button: 0, pointerType: 'touch', clientX: 25 };
    await fire(wave, 'pointerdown', pointer);
    await fire(wave, 'pointermove', { ...pointer, clientX: 60 });
    await fire(page.window, n % 2 ? 'blur' : 'resize');
    await fire(wave, 'pointerup', { ...pointer, clientX: 80 });
    assert.deepEqual([Number(page.$('editor-start').value), Number(page.$('editor-end').value)], [0, 8000]);
    assert.equal(captured(), null);
    assert.equal(page.$('editor-undo').disabled, true, 'selection interruption creates no audio edit');
    assert.match(page.text('editor-info'), /8000 frames/);
  }
  await fire(page.window, 'pagehide');
});
