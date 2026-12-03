"""Portable rack and export checks using synthetic files on an isolated origin."""
import io
import json
import struct
import wave

from playwright.sync_api import expect


def check_workstation_files(browser, origin):
    context = browser.new_context(accept_downloads=True)
    try:
        page = context.new_page()
        page.goto(origin + '/effects/')
        bypass = page.get_by_role('button', name='Contour bypass')
        bypass.click()
        with page.expect_download() as result:
            page.locator('#rack-save').click()
        saved = result.value.path().read_bytes()
        assert result.value.suggested_filename == 'rack.daewaeb-fx'
        assert json.loads(saved)['layout']['devices'][0]['bypassed']
        bypass.click()
        preset = {'name': 'rack.daewaeb-fx', 'mimeType': 'application/json', 'buffer': saved}
        page.locator('#rack-open').set_input_files(preset)
        expect(bypass).to_have_attribute('aria-pressed', 'true')
        page.locator('#undo').click()
        expect(bypass).to_have_attribute('aria-pressed', 'false')
        page.locator('#rack-open').set_input_files({**preset, 'buffer': b'{}'})
        expect(page.locator('#layout-status')).to_contain_text('Preset rejected')
        expect(bypass).to_have_attribute('aria-pressed', 'false')

        # A preset read started before a live slider gesture must not replace
        # its DOM or discard the edit before the native change event.
        page.evaluate("""() => {
            const original = Blob.prototype.arrayBuffer;
            File.prototype.arrayBuffer = function() {
                if (this.name !== 'delayed.daewaeb-fx') return original.call(this);
                return new Promise(resolve => {
                    window.finishPresetRead = async () => resolve(await original.call(this));
                });
            };
        }""")
        page.locator('#rack-open').set_input_files({**preset, 'name': 'delayed.daewaeb-fx'})
        page.wait_for_function("typeof window.finishPresetRead === 'function'")
        assert page.evaluate("""async () => {
            const slider = document.querySelector('[data-kind="eq"] input[data-parameter="low"]');
            slider.value = '4';
            slider.dispatchEvent(new Event('input', {bubbles: true}));
            await window.finishPresetRead();
            await new Promise(resolve => setTimeout(resolve, 0));
            if (!slider.isConnected) return false;
            slider.dispatchEvent(new Event('change', {bubbles: true}));
            const saved = JSON.parse(localStorage.getItem('daewaeb:effects-layout:v1'));
            return saved.devices.find(d => d.kind === 'eq').params.low === 4;
        }""")
        expect(bypass).to_have_attribute('aria-pressed', 'false')

        # Pressing the existing thumb can emit pointerdown without input.
        # Release a second pending preset during that interval, then edit.
        page.evaluate("delete window.finishPresetRead")
        page.locator('#rack-open').set_input_files({**preset, 'name': 'delayed.daewaeb-fx'})
        page.wait_for_function("typeof window.finishPresetRead === 'function'")
        assert page.evaluate("""async () => {
            const slider = document.querySelector('[data-kind="eq"] input[data-parameter="low"]');
            slider.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, pointerId: 1, button: 0}));
            await window.finishPresetRead();
            await new Promise(resolve => setTimeout(resolve, 0));
            if (!slider.isConnected || slider.value !== '4') return false;
            slider.value = '5';
            slider.dispatchEvent(new Event('input', {bubbles: true}));
            slider.dispatchEvent(new Event('change', {bubbles: true}));
            const saved = JSON.parse(localStorage.getItem('daewaeb:effects-layout:v1'));
            return saved.devices.find(d => d.kind === 'eq').params.low === 5;
        }""")
        expect(bypass).to_have_attribute('aria-pressed', 'false')

        page.goto(origin + '/instruments/')
        octave = page.locator('#instrument-octave')
        octave.select_option('5')
        expect(page.locator('#instrument-status')).to_contain_text('C5–C6')
        keys = page.locator('#instrument-keys')
        keys.get_by_role('button', name='C5', exact=True).press('w')
        expect(page.locator('#instrument-status')).to_have_text('Audition: C♯5')
        expect(keys.get_by_role('button', name='C♯5')).to_be_focused()
        page.keyboard.press('Escape')
        expect(page.locator('#instrument-status')).to_have_text('Sound stopped.')
        octave.focus()
        page.keyboard.press('k')
        expect(page.locator('#instrument-status')).to_have_text('Sound stopped.')

        instrument_preset = {
            'name': 'delayed.daewaeb-instrument', 'mimeType': 'application/json',
            'buffer': json.dumps({'format': 'daewaeb.instrument', 'version': 1, 'instrument': {
                'waveform': 'square', 'attack': 0.02, 'release': 0.4, 'cutoff': 3200,
            }}).encode(),
        }
        page.evaluate("""() => {
            const original = Blob.prototype.arrayBuffer;
            File.prototype.arrayBuffer = function() {
                if (this.name !== 'delayed.daewaeb-instrument') return original.call(this);
                return new Promise(resolve => {
                    window.finishInstrumentRead = async () => resolve(await original.call(this));
                });
            };
        }""")
        page.locator('#instrument-file').set_input_files(instrument_preset)
        page.wait_for_function("typeof window.finishInstrumentRead === 'function'")
        cutoff = page.locator('#instrument-cutoff')
        cutoff.fill('6400')
        page.evaluate("""async () => {
            await window.finishInstrumentRead();
            await new Promise(resolve => setTimeout(resolve, 0));
        }""")
        expect(cutoff).to_have_value('6400')
        expect(page.locator('#instrument-waveform')).to_have_value('triangle')
        cutoff.press('Tab')
        with page.expect_download() as drafted:
            page.locator('#instrument-save').click()
        draft_preset = json.loads(drafted.value.path().read_bytes())
        assert draft_preset['instrument']['cutoff'] == 6400
        assert draft_preset['instrument']['waveform'] == 'triangle'

        # A native pointer-down can precede input; a pending file must not
        # replace the field while the user is beginning to edit it.
        page.evaluate('delete window.finishInstrumentRead')
        page.locator('#instrument-file').set_input_files(instrument_preset)
        page.wait_for_function("typeof window.finishInstrumentRead === 'function'")
        box = cutoff.bounding_box()
        assert box is not None
        page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        page.mouse.down()
        try:
            page.evaluate("""async () => {
                await window.finishInstrumentRead();
                await new Promise(resolve => setTimeout(resolve, 0));
            }""")
            expect(cutoff).to_have_value('6400')
            expect(page.locator('#instrument-waveform')).to_have_value('triangle')
        finally:
            page.mouse.up()
        page.locator('#instrument-file').set_input_files({**instrument_preset, 'name': 'fresh.daewaeb-instrument'})
        expect(cutoff).to_have_value('3200')
        expect(page.locator('#instrument-waveform')).to_have_value('square')
        page.locator('#instrument-reset').click()
        expect(cutoff).to_have_value('8000')
        expect(page.locator('#instrument-waveform')).to_have_value('triangle')
        print('Instrument preset reads preserve numeric drafts and native pointer gestures; fresh preset and reset: passed', flush=True)

        source = io.BytesIO()
        with wave.open(source, 'wb') as audio:
            audio.setparams((2, 2, 16000, 0, 'NONE', 'not compressed'))
            audio.writeframes(struct.pack('<6h', 32767, -32768, 1, 2, -105, 37))
        page.goto(origin + '/export/')
        page.locator('#export-file').set_input_files({
            'name': 'stereo.wav', 'mimeType': 'audio/wav', 'buffer': source.getvalue(),
        })
        page.locator('#export-channels').select_option('right')
        # Cancel synchronously so a machine fast enough to finish a three-frame
        # render between separate automation commands still exercises the race.
        page.evaluate("""() => {
            document.querySelector('#export-render').click();
            document.querySelector('#export-cancel').click();
        }""")
        expect(page.locator('#export-status')).to_have_text('Render cancelled.')
        expect(page.locator('#export-download')).to_be_hidden()
        page.locator('#export-render').click()
        expect(page.locator('#export-download')).to_be_visible()
        with page.expect_download() as result:
            page.locator('#export-download').click()
        with wave.open(str(result.value.path()), 'rb') as audio:
            assert (audio.getnchannels(), audio.getframerate()) == (1, 16000)
            assert struct.unpack('<3h', audio.readframes(3)) == (-32768, 2, 37)
        page.locator('#export-channels').select_option('original')
        expect(page.locator('#export-download')).to_be_hidden()
        # This output is already rendered by OfflineAudioContext. Hosts that
        # restrict workers still support the native, unchanged-channel download.
        composition = page.evaluate("""async () => {
            const policy = document.createElement('meta');
            policy.httpEquiv = 'Content-Security-Policy';
            policy.content = "worker-src 'none'";
            document.head.append(policy);
            const {createProject} = await import('/src/core/project.js');
            return JSON.stringify(createProject());
        }""")
        page.locator('#export-file').set_input_files({
            'name': 'song.daewaeb.json', 'mimeType': 'application/json', 'buffer': composition.encode(),
        })
        page.locator('#export-render').click()
        expect(page.locator('#export-download')).to_be_visible()
        with page.expect_download() as native:
            page.locator('#export-download').click()
        with wave.open(str(native.value.path()), 'rb') as audio:
            assert (audio.getnchannels(), audio.getframerate()) == (2, 44100)
            assert audio.getnframes() > 0
        print('Portable rack, keyboard audition, cancellable PCM channels and native export under worker restrictions: passed', flush=True)
    finally:
        context.close()
