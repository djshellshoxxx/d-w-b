"""Standalone imported Mixer exact controls, lifetime fences and portable identity."""
import io
import json
import struct
import wave
from playwright.sync_api import expect

def _wav():
    out=io.BytesIO()
    with wave.open(out,'wb') as writer:
        writer.setnchannels(1);writer.setsampwidth(2);writer.setframerate(8000)
        writer.writeframes(struct.pack('<h',4096)*800)
    return out.getvalue()

def check_imported_mixer_exact(browser,origin):
    context=browser.new_context(viewport={'width':390,'height':900})
    try:
        page=context.new_page();errors=[]
        page.on('pageerror',lambda error:errors.append(str(error)))
        page.goto(origin+'/mixer/?media=1')
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery ready.')
        fixture=_wav()
        page.locator('#media-import').set_input_files([
            {'name':'First.wav','mimeType':'audio/wav','buffer':fixture},
            {'name':'Second.wav','mimeType':'audio/wav','buffer':fixture}])
        first=page.locator('.media-strip').first
        gain=first.locator('[data-media-exact="gain"]')
        pan=first.locator('[data-media-exact="pan"]')
        gain.click();gain.fill('35');gain.press('Enter');expect(gain).to_have_value('35')
        expect(first.get_by_role('slider',name='Gain',exact=True)).to_have_value('0.35')
        pan.click();pan.fill('-25');pan.press('Enter');expect(pan).to_have_value('-25')
        master=page.locator('#media-master-controls [data-media-exact="gain"]')
        master.click();master.fill('80');master.press('Enter');expect(page.locator('#media-master')).to_have_value('0.8')
        page.locator('#media-undo').click();expect(master).to_have_value('100')
        page.locator('#media-redo').click();expect(master).to_have_value('80')
        # Invalid and canceled input preserves the model and remains visible after a history rebuild.
        gain=page.locator('.media-strip').first.locator('[data-media-exact="gain"]')
        gain.click();gain.fill('100.5');gain.press('Enter');expect(gain).to_have_value('35')
        gain.click();gain.fill('12');gain.press('Escape');expect(gain).to_have_value('35')
        gain.click();gain.fill('12')
        page.locator('.media-strip').first.locator('[data-media-reset="gain"]').click()
        expect(gain).to_have_value('100')
        page.locator('#media-undo').click()
        expect(gain).to_have_value('35')
        page.locator('.media-strip').first.locator('[data-media-reset="pan"]').click()
        expect(page.locator('.media-strip').first.locator('[data-media-exact="pan"]')).to_have_value('0')
        page.locator('#media-undo').click()
        expect(page.locator('.media-strip').first.locator('[data-media-exact="pan"]')).to_have_value('-25')
        with page.expect_download() as download:page.locator('#media-save').click()
        package=download.value.path().read_bytes()
        assert package[:8]==b'DWMIX001'
        size=struct.unpack_from('<I',package,8)[0]
        meta=json.loads(package[12:12+size]);assert meta['masterGain']==.8
        assert meta['tracks'][0]['gain']==.35 and meta['tracks'][0]['pan']==-.25
        offset=12+size
        for track in meta['tracks']:
            assert package[offset:offset+track['byteLength']]==fixture
            offset+=track['byteLength']
        # Keep retired native nodes to deliver late events after removing an earlier row.
        page.evaluate('''() => {
          window.retiredGain=document.querySelector('.media-strip input[type=range]');
          window.retiredNumber=document.querySelector('.media-strip [data-media-exact=gain]');
          window.retiredMute=document.querySelector('.media-strip input[type=checkbox]');
          window.retiredRemove=document.querySelector('.media-strip button[aria-label="Remove First.wav"]');
          window.retiredGain.focus();window.retiredGain.dispatchEvent(new PointerEvent('pointerdown',{button:0,isPrimary:true,bubbles:true}));
          window.retiredNumber.focus();window.retiredNumber.value='10';window.retiredNumber.dispatchEvent(new Event('input',{bubbles:true}));
        }''')
        # Remove without blurring first: this exercises the pending draft's frozen lifetime.
        page.locator('.media-strip').first.get_by_role('button',name='Remove First.wav').evaluate('button=>button.click()')
        page.evaluate('''() => {for(const node of [retiredGain,retiredNumber]){node.value=node.type==='range'?'0.1':'10';node.dispatchEvent(new Event('input',{bubbles:true}));node.dispatchEvent(new Event('change',{bubbles:true}));}}''')
        page.evaluate("retiredMute.checked=true;retiredMute.dispatchEvent(new Event('change'));retiredRemove.click()")
        expect(page.locator('.media-strip')).to_have_count(1)
        expect(page.locator('.media-strip [data-media-exact="gain"]')).to_have_value('100')
        # Reopen the downloaded project and verify exact controls, then actual IndexedDB recovery.
        page.on('dialog',lambda dialog:dialog.accept())
        page.locator('#media-open').set_input_files({'name':'Exact.daewaeb-mix','mimeType':'application/octet-stream','buffer':package})
        expect(page.locator('.media-strip')).to_have_count(2)
        expect(page.locator('.media-strip').first.locator('[data-media-exact="gain"]')).to_have_value('35')
        expect(page.locator('.media-strip').first.locator('[data-media-exact="pan"]')).to_have_value('-25')
        page.evaluate('''() => {
          window.persistentMaster=document.querySelector('#media-master-controls [data-media-exact=gain]');
          persistentMaster.focus();persistentMaster.value='40';persistentMaster.dispatchEvent(new Event('input',{bubbles:true}));
        }''')
        page.locator('#media-import').set_input_files({'name':'Third.wav','mimeType':'audio/wav','buffer':fixture})
        expect(page.locator('.media-strip')).to_have_count(3)
        page.evaluate('''() => {
          persistentMaster.blur();persistentMaster.focus();
          persistentMaster.dispatchEvent(new KeyboardEvent('keydown',{key:'4',repeat:true,bubbles:true}));
          persistentMaster.value='40';persistentMaster.dispatchEvent(new Event('input',{bubbles:true}));persistentMaster.dispatchEvent(new Event('change',{bubbles:true}));
        }''')
        expect(page.locator('#media-master-controls [data-media-exact="gain"]')).to_have_value('80')
        page.locator('#media-undo').click()
        expect(page.locator('.media-strip')).to_have_count(2)
        page.evaluate('''() => {
          window.persistentMasterRange=document.getElementById('media-master');
          persistentMasterRange.focus();persistentMasterRange.value='0.4';persistentMasterRange.dispatchEvent(new Event('input',{bubbles:true}));
        }''')
        page.locator('#media-import').set_input_files({'name':'Third.wav','mimeType':'audio/wav','buffer':fixture})
        expect(page.locator('.media-strip')).to_have_count(3)
        page.evaluate('''() => {
          persistentMasterRange.blur();persistentMasterRange.focus();
          persistentMasterRange.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',repeat:true,bubbles:true}));
          persistentMasterRange.value='0.4';persistentMasterRange.dispatchEvent(new Event('input',{bubbles:true}));persistentMasterRange.dispatchEvent(new Event('change',{bubbles:true}));
        }''')
        expect(page.locator('#media-master')).to_have_value('0.8')
        page.locator('#media-undo').click()
        expect(page.locator('.media-strip')).to_have_count(2)
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery saved.')
        page.reload()
        expect(page.locator('#media-recovery-state')).to_have_text('Local media recovery restored.')
        expect(page.locator('.media-strip').first.locator('[data-media-exact="gain"]')).to_have_value('35')
        for width in [320,390,768,1280]:
            page.set_viewport_size({'width':width,'height':900})
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),width
            for control in page.locator('[data-media-exact], [data-media-reset]').all():
                box=control.bounding_box();assert box and box['width']>=44 and box['height']>=44,(width,box)
        assert not errors,errors
        print('Imported Mixer exact controls: numerical/range agreement, history, invalid/cancel, retired-control refusal, byte-identical WAV package, reopen/recovery and four widths passed',flush=True)
    finally:context.close()
