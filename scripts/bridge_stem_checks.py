"""Native attached-stem controls, exact source preservation and audible exports."""
import io
import json
import re
import struct
import wave

from playwright.sync_api import expect

from bridge_loop_checks import expect_bridge_connected, play_with_diagnostics
from rack_smoke_helpers import (
    SLOW, activate_button, bridge_lamp, close_studio, open_rack, open_studio, studio_history,
)


def check_bridge_stem_controls(browser, origin):
    context = browser.new_context(accept_downloads=True)
    errors = []
    context.on('page', lambda opened: opened.on('pageerror', lambda error: errors.append(str(error))))
    try:
        page = context.new_page()
        open_rack(page, origin, session='stem-controls-ui')
        open_studio(page)
        fixture = page.evaluate("""async () => {
            const {createProject} = await import('/src/core/project.js');
            const {encodeWav} = await import('/src/core/synthesis.js');
            const {encodeMediaMix} = await import('/src/core/media-mix.js');
            const project = createProject();
            project.name = 'Stem control fixture';
            project.notes = []; project.drums = [];
            project.master.gain = 1;
            Object.assign(project.transport, {bpm:240,loop:true,loopStart:0,loopEnd:4,metronome:false});
            project.settings.autosave = false;
            project.settings.heartbeatTimeoutMs = 4000;
            const makeTrack = async (id, name, sample, pan) => {
                const pcm = new Float32Array(8000).fill(sample);
                const bytes = await encodeWav({numberOfChannels:1,sampleRate:8000,
                    length:pcm.length,getChannelData:()=>pcm}).arrayBuffer();
                return {id,name,gain:1,pan,mute:false,solo:false,bytes};
            };
            const tracks = [
                await makeTrack('left', '<img src=x onerror="window.stemLabelExecuted=true">', 0.25, -1),
                await makeTrack('right', 'Right reference', 0.125, 1),
            ];
            const mix = {name:'Two original stems',masterGain:1,tracks};
            const replacement = {name:'Replacement with reused IDs',masterGain:0.6,
                tracks:tracks.map((track,index)=>({...track,gain:index===0?0.2:0.7}))};
            return {project,media:Array.from(new Uint8Array(encodeMediaMix(mix))),
                replacement:Array.from(new Uint8Array(encodeMediaMix(replacement))),
                assets:tracks.map(track=>({id:track.id,name:track.name,bytes:Array.from(new Uint8Array(track.bytes))}))};
        }""")
        assets = {track['id']: bytes(track['bytes']) for track in fixture['assets']}
        # The source encoder truncates to PCM16. Use the actual saved samples,
        # not the ideal floating-point constants used to construct the fixture.
        source_left = struct.unpack_from('<h', assets['left'], 44)[0] / 32768
        source_right = struct.unpack_from('<h', assets['right'], 44)[0] / 32768
        # Hidden file inputs bypass the disabled visible picker. Wait for the
        # same authority and exclusive-operation gate a real user must observe.
        expect(page.locator('#open')).to_be_enabled()
        page.locator('#project-file').set_input_files({
            'name': 'stems.daewaeb.json', 'mimeType': 'application/json',
            'buffer': json.dumps(fixture['project']).encode(),
        })
        expect(page.locator('#project-name')).to_have_value('Stem control fixture')

        def checkpoint():
            activate_button(page.locator('#checkpoint'))
            expect(page.locator('#checkpoint')).to_be_enabled()
            expect(page.locator('#save-status')).to_contain_text('Saved ')

        def inspect_bundle(data):
            assert data[:8] == b'DWBRG001'
            project_length, media_length = struct.unpack_from('<II', data, 8)
            assert len(data) == 16 + project_length + media_length
            project = json.loads(data[16:16 + project_length])
            media = data[16 + project_length:]
            assert media[:8] == b'DWMIX001'
            metadata_length, = struct.unpack_from('<I', media, 8)
            manifest = json.loads(media[12:12 + metadata_length])
            offset = 12 + metadata_length
            assert [track['id'] for track in manifest['tracks']] == ['left', 'right']
            for track in manifest['tracks']:
                source = media[offset:offset + track['byteLength']]
                assert source == assets[track['id']], 'Stem edits must preserve each complete original WAV byte-for-byte'
                offset += track['byteLength']
            assert offset == len(media)
            return project, manifest

        def save_bundle():
            with page.expect_download() as download:
                activate_button(page.locator('#save-bundle'))
            data = download.value.path().read_bytes()
            return data, inspect_bundle(data)[1]

        def recovery_pair():
            return page.evaluate("""async () => {
                const {BridgeWholeStateRecoveryStore} = await import('/src/core/bridge-project-recovery.js');
                const store = new BridgeWholeStateRecoveryStore('stem-controls-ui');
                try {
                    const pair = await store.read();
                    return {token:pair.token, states:['latest','previous'].map(which=>pair[which] && ({
                        project:pair[which].project,
                        media:Array.from(new Uint8Array(pair[which].mediaBytes)),
                    }))};
                } finally { await store.close(); }
            }""")

        def export_pcm(left, right):
            with page.expect_download(timeout=30000) as download:
                activate_button(page.locator('#export-wav'))
            with wave.open(io.BytesIO(download.value.path().read_bytes()), 'rb') as audio:
                assert (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) == (2, 2, 44100)
                assert audio.getnframes() >= 2 * 44100
                audio.setpos(4410)
                pcm = list(struct.iter_unpack('<hh', audio.readframes(4410)))
            # Build the independently calculated stereo signal at its original
            # sample rate. Native resampling can produce phase-dependent ripple
            # even on a constant source (Firefox observed 16 PCM16 codes).
            # Compare every exported frame to a separate native reference,
            # not to the pre-resampling constant; retain the two-code limit.
            reference = page.evaluate("""async ([left, right]) => {
                const context = new OfflineAudioContext(2, 105840, 44100);
                const buffer = context.createBuffer(2, 8000, 8000);
                buffer.getChannelData(0).fill(left);
                buffer.getChannelData(1).fill(right);
                const source = context.createBufferSource();
                source.buffer = buffer;
                source.connect(context.destination);
                source.start(0);
                const rendered = await context.startRendering();
                return [0, 1].map(channel => Array.from(
                    rendered.getChannelData(channel).slice(4410, 8820), value => {
                        const bounded = Math.max(-1, Math.min(1, value));
                        return Math.trunc(bounded * (bounded < 0 ? 32768 : 32767));
                    }));
            }""", [left, right])
            assert len(pcm) == 4410 and all(len(channel) == len(pcm) for channel in reference)
            for channel in (0, 1):
                nominal = int((left, right)[channel] * (32768 if (left, right)[channel] < 0 else 32767))
                # Bound the reference's resampling error independently (0.1%
                # full scale). Exact mute remains exact in the reference.
                assert all(abs(code - nominal) <= 32 for code in reference[channel])
                if nominal == 0:
                    assert all(code == 0 for code in reference[channel])
                error = max(abs(frame[channel] - expected) for frame, expected in zip(pcm, reference[channel]))
                assert error <= 2, {'channel': channel, 'max_pcm_error': error,
                    'actual_range': (min(frame[channel] for frame in pcm), max(frame[channel] for frame in pcm)),
                    'reference_range': (min(reference[channel]), max(reference[channel]))}

        def drag_slider(target, selector, fraction, wait=True):
            control = target.locator(selector)
            expect(control).to_be_enabled()
            control.scroll_into_view_if_needed()
            box = control.bounding_box()
            assert box and box['width'] > 40
            current = float(control.input_value())
            minimum = float(control.get_attribute('min'))
            maximum = float(control.get_attribute('max'))
            current_fraction = (current - minimum) / (maximum - minimum)
            start = box['x'] + 8 + (box['width'] - 16) * current_fraction
            end = box['x'] + 8 + (box['width'] - 16) * fraction
            target.mouse.move(start, box['y'] + box['height'] / 2)
            target.mouse.down()
            target.mouse.move(end, box['y'] + box['height'] / 2, steps=6)
            value = control.input_value()
            target.mouse.up()
            if wait:
                expect(target.locator('#media-controls')).to_have_attribute('aria-busy', 'false', timeout=SLOW)
                expect(control).to_have_value(value)
            return float(value)

        checkpoint()
        page.once('dialog', lambda dialog: dialog.accept())
        activate_button(page.locator('#migrate-recovery'))
        expect(page.locator('#migrate-recovery')).to_be_hidden()
        expect(page.locator('#attach-mix')).to_be_enabled()
        page.locator('#mix-file').set_input_files({
            'name': 'stems.daewaeb-mix', 'mimeType': 'application/octet-stream', 'buffer': bytes(fixture['media']),
        })
        expect(page.locator('#media-controls')).to_be_visible()
        expect(page.locator('#media-track-0-name')).to_have_text(fixture['assets'][0]['name'])
        expect(page.locator('#media-track-0-name img')).to_have_count(0)
        assert page.evaluate('() => !window.stemLabelExecuted')
        expect(page.locator('#media-controls-help')).to_contain_text('stop playback at the start')
        expect(page.locator('#media-master-gain')).to_have_value('1')
        initial, _ = save_bundle()
        export_pcm(source_left, source_right)

        peer = context.new_page()
        peer.goto(origin + '/mixer/?session=stem-controls-ui', wait_until='domcontentloaded')
        expect(peer.locator('#connection-state')).to_have_text('Standalone')
        expect(peer.locator('#media-controls')).to_be_hidden()
        peer.locator('#connect').click()
        expect_bridge_connected(page, peer, page_errors=errors)
        expect(peer.locator('#media-track-0-name')).to_have_text(fixture['assets'][0]['name'])
        expect(peer.locator('#media-track-0-gain')).to_be_enabled()
        for control in ['save-project', 'export-wav', 'detach']:
            expect(peer.locator('#' + control)).to_be_disabled()
        close_studio(page)
        play_with_diagnostics(page, peer, page_errors=errors)
        peer.bring_to_front()
        gain = drag_slider(peer, '#media-track-0-gain', 0.5)
        assert 0.4 < gain < 0.6
        expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '0')
        open_studio(page)
        expect(page.locator('#media-track-0-gain')).to_have_value(str(gain))
        expect(page.locator('#position')).to_have_text('001.1.00')
        changed, manifest = save_bundle()
        assert manifest['tracks'][0]['gain'] == gain
        export_pcm(source_left * gain, source_right)
        studio_history(page, 'undo')
        expect(peer.locator('#media-track-0-gain')).to_have_value('1')
        assert save_bundle()[0] == initial, 'one drag must create exactly one reversible media edit'
        expect(page.locator('#rack-redo')).to_be_enabled()

        # A drag returned to its starting value must preserve audio, redo and
        # the durable recovery generations without an unnecessary media rebuild.
        checkpoint()
        pair_before_noop = recovery_pair()
        close_studio(page)
        play_with_diagnostics(page, peer, page_errors=errors)
        peer.bring_to_front()
        slider = peer.locator('#media-track-0-gain')
        slider.scroll_into_view_if_needed()
        box = slider.bounding_box()
        peer.mouse.move(box['x'] + box['width'] - 2, box['y'] + box['height'] / 2)
        peer.mouse.down()
        peer.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        peer.mouse.move(box['x'] + box['width'] - 2, box['y'] + box['height'] / 2)
        assert slider.input_value() == '1'
        peer.mouse.up()
        expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '1')
        expect(page.locator('#rack-redo')).to_be_enabled()
        assert recovery_pair() == pair_before_noop
        open_studio(page)
        assert save_bundle()[0] == initial
        studio_history(page, 'redo')
        expect(peer.locator('#media-track-0-gain')).to_have_value(str(gain))
        expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '0')
        assert save_bundle()[0] == changed

        # Keyboard and button controls all alter the saved, rendered media.
        peer.locator('#media-track-0-pan').press('End')
        expect(page.locator('#media-track-0-pan')).to_have_value('1')
        export_pcm(0, source_left * gain + source_right)
        peer.locator('#media-track-0-mute').click()
        expect(page.locator('#media-track-0-mute')).to_have_attribute('aria-pressed', 'true')
        export_pcm(0, source_right)
        page.locator('#media-track-0-solo').click()
        expect(peer.locator('#media-track-0-solo')).to_have_attribute('aria-pressed', 'true')
        export_pcm(0, 0)  # A muted solo does not let unrelated stems through.
        peer.locator('#media-track-0-mute').press('Enter')
        expect(page.locator('#media-track-0-mute')).to_have_attribute('aria-pressed', 'false')
        export_pcm(0, source_left * gain)
        master = drag_slider(page, '#media-master-gain', 0.5)
        assert 0.4 < master < 0.6
        expect(peer.locator('#media-master-gain')).to_have_value(str(master))
        export_pcm(0, source_left * gain * master)
        edited, manifest = save_bundle()
        assert manifest['masterGain'] == master
        assert manifest['tracks'][0]['pan'] == 1
        assert manifest['tracks'][0]['solo'] is True
        studio_history(page, 'undo')
        expect(peer.locator('#media-master-gain')).to_have_value('1')
        studio_history(page, 'redo')
        expect(peer.locator('#media-master-gain')).to_have_value(str(master))
        assert save_bundle()[0] == edited

        # A peer update cancels the current drag instead of retargeting it.
        slider = peer.locator('#media-track-0-gain')
        slider.scroll_into_view_if_needed()
        box = slider.bounding_box()
        peer.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        peer.mouse.down()
        peer.mouse.move(box['x'] + box['width'] * 0.8, box['y'] + box['height'] / 2)
        assert float(slider.input_value()) != gain
        page.locator('#media-track-1-solo').click()
        expect(peer.locator('#media-track-1-solo')).to_have_attribute('aria-pressed', 'true')
        expect(slider).to_have_value(str(gain))
        # Moving focus must not clear cancellation while the old pointer is
        # still held: any trailing native input belongs to the canceled drag.
        expect(slider).to_be_focused()
        peer.keyboard.press('Tab')
        expect(slider).not_to_be_focused()
        peer.mouse.move(box['x'] + box['width'] * 0.9, box['y'] + box['height'] / 2)
        expect(slider).to_have_value(str(gain))
        peer.mouse.up()
        expect(peer.locator('#media-controls-status')).to_contain_text('unfinished stem edit was canceled')
        before_replacement, manifest = save_bundle()
        assert manifest['tracks'][0]['gain'] == gain

        # A deliberate keyboard edit starts new intent after cancellation.
        # Use the page keyboard after one explicit focus: locator.press would
        # refocus the range and conceal focus lost during a pending command.
        peer.bring_to_front()
        slider.focus()
        peer.keyboard.press('Home')
        expect(page.locator('#media-track-0-gain')).to_have_value('0')
        expect(peer.locator('#media-controls')).to_have_attribute('aria-busy', 'false', timeout=SLOW)
        expect(slider).to_be_focused()
        for value in ['0.01', '0.02']:
            peer.keyboard.press('ArrowRight')
            expect(page.locator('#media-track-0-gain')).to_have_value(value)
            expect(peer.locator('#media-controls')).to_have_attribute('aria-busy', 'false', timeout=SLOW)
            expect(slider).to_be_focused()
        for _ in range(3):
            studio_history(page, 'undo')
        expect(slider).to_have_value(str(gain))
        assert save_bundle()[0] == before_replacement

        # Delay the existing request boundary after UI intent is captured. A
        # replacement can reuse IDs; the pinned payload revision must still fail.
        peer.evaluate("""async () => {
            const {SessionClient} = await import('/src/core/session.js');
            const original = SessionClient.prototype.request;
            SessionClient.prototype.request = function(action,payload) {
                if (action==='command' && payload?.type==='media.track.set') {
                    SessionClient.prototype.request = original;
                    return new Promise(resolve=>window.releaseStemRequest=resolve)
                        .then(()=>original.call(this,action,payload));
                }
                return original.call(this,action,payload);
            };
        }""")
        drag_slider(peer, '#media-track-0-gain', 0.8, wait=False)
        expect(peer.locator('#media-controls')).to_have_attribute('aria-busy', 'true')
        for selector in ['#media-master-gain', '#media-track-0-gain', '#media-track-0-pan', '#media-track-0-mute', '#media-track-1-solo']:
            expect(peer.locator(selector)).to_be_disabled()
        expect(page.locator('#attach-mix')).to_be_enabled()
        page.locator('#mix-file').set_input_files({
            'name': 'replacement.daewaeb-mix', 'mimeType': 'application/octet-stream', 'buffer': bytes(fixture['replacement']),
        })
        expect(page.locator('.media-controls-name')).to_have_text('Replacement with reused IDs')
        expect(peer.locator('.media-controls-name')).to_have_text('Replacement with reused IDs')
        replacement, manifest = save_bundle()
        assert manifest['tracks'][0]['gain'] == 0.2
        peer.evaluate('window.releaseStemRequest()')
        expect(peer.locator('#media-controls')).to_have_attribute('aria-busy', 'false', timeout=SLOW)
        expect(peer.locator('#media-controls-status')).to_contain_text(re.compile('changed|retry', re.I))
        expect(peer.locator('#media-track-0-gain')).to_have_value('0.2')
        assert save_bundle()[0] == replacement
        studio_history(page, 'undo')
        expect(peer.locator('.media-controls-name')).to_have_text('Two original stems')
        assert save_bundle()[0] == before_replacement
        studio_history(page, 'redo')
        expect(peer.locator('.media-controls-name')).to_have_text('Replacement with reused IDs')
        checkpoint()
        assert save_bundle()[0] == replacement

        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#owner-badge')).to_have_text('Session owner')
        open_studio(page)
        expect(page.locator('#media-track-0-gain')).to_have_value('0.2')
        expect(page.locator('#media-master-gain')).to_have_value('0.6')
        expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '0')
        assert save_bundle()[0] == replacement
        expect(peer.locator('#connection-state')).to_have_text('Bridge disconnected', timeout=8000)
        expect(peer.locator('#media-track-0-gain')).to_be_disabled()
        expect(peer.locator('#detach')).to_be_disabled()
        peer.bring_to_front()
        peer.locator('#connect').click()
        expect_bridge_connected(page, peer, page_errors=errors)
        expect(peer.locator('#media-track-0-gain')).to_be_enabled()
        expect(peer.locator('#media-track-0-gain')).to_have_value('0.2')
        activate_button(page.locator('#detach-mix'))
        expect(page.locator('#media-controls')).to_be_hidden()
        expect(peer.locator('#media-controls')).to_be_hidden()
        expect(peer.locator('#detach')).to_be_enabled()
        # Detach publishes the new in-memory state before its second recovery
        # checkpoint finishes. The hidden panel does not prove that the owner
        # has released the exclusive file-operation gate.
        expect(page.locator('#open-bundle')).to_be_enabled()
        page.locator('#bundle-file').set_input_files({
            'name': 'saved-stems.daewaeb-bridge', 'mimeType': 'application/octet-stream', 'buffer': replacement,
        })
        expect(page.locator('#media-controls')).to_be_visible()
        expect(peer.locator('#media-track-0-gain')).to_have_value('0.2')
        expect(peer.locator('#detach')).to_be_disabled()
        assert save_bundle()[0] == replacement

        viewer = context.new_page()
        open_rack(viewer, origin, session='stem-controls-ui', owner=False)
        expect(viewer.locator('#owner-badge')).to_have_text('Viewer (read-only)')
        open_studio(viewer)
        expect(viewer.locator('#media-controls')).to_be_hidden()
        viewer.close()
        for target in [page, peer]:
            target.set_viewport_size({'width': 390, 'height': 844})
            target.locator('#media-controls').scroll_into_view_if_needed()
            assert target.locator('#media-controls').evaluate("""node => {
                const controls=[...node.querySelectorAll('input,button')];
                return node.scrollWidth<=node.clientWidth+1 && controls.every(control=>{
                    const box=control.getBoundingClientRect();
                    return box.left>=0 && box.right<=innerWidth+1 && box.height>=36;
                });
            }"""), 'Attached-stem controls must fit a narrow screen with usable touch targets'

        # An older v2 host can declare attached media without the optional
        # control metadata. The newer client must expose no fabricated controls.
        old_host = context.new_page()
        # Root redirects to Bridge; use a stable same-origin document that
        # does not acquire a session or start another workspace owner.
        old_host.goto(origin + '/export/', wait_until='domcontentloaded')
        expect(old_host.locator('h1')).to_have_text('Export audio')
        assert old_host.evaluate("""async () => {
            const {SessionHost} = await import('/src/core/session.js');
            const {createProject} = await import('/src/core/project.js');
            const project=createProject();
            window.stemOldHost = new SessionHost({session:'stem-old-host',
                getSnapshot:()=>({project,revision:0,mediaAttached:true,stats:{playing:false,beat:0}}),
                onCommand:()=>{throw new Error('Old host cannot edit media');},onAction:()=>{}});
            return window.stemOldHost.start();
        }""")
        old_peer = context.new_page()
        old_peer.goto(origin + '/mixer/?session=stem-old-host', wait_until='domcontentloaded')
        expect(old_peer.locator('#connection-state')).to_have_text('Standalone')
        old_peer.locator('#connect').click()
        expect_bridge_connected(old_host, old_peer, page_errors=errors)
        expect(old_peer.locator('#media-controls-status')).to_contain_text('unavailable from this Bridge')
        expect(old_peer.locator('.media-controls-body')).to_be_hidden()
        for control in ['save-project', 'export-wav', 'detach']:
            expect(old_peer.locator('#' + control)).to_be_disabled()
        old_host.evaluate('window.stemOldHost.close()')
        assert not errors, errors
        print('Bridge stems: original WAVs, gain/pan/mute/solo/submix PCM, peer history, stale gestures, no-op, recovery and narrow controls: passed', flush=True)
    finally:
        context.close()
