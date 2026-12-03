"""Native Bridge loop controls, complete portable state and one-pass exports."""
import io
import json
import struct
import wave

from playwright.sync_api import expect


def expect_bridge_connected(owner, peer, timeout=5000, page_errors=()):
    """Keep the existing assertion; report both pages' state only on failure."""
    try:
        expect(peer.locator('#connection-state')).to_have_text('Bridge connected', timeout=timeout)
    except AssertionError:
        for role, target in [('owner', owner), ('peer', peer)]:
            try:
                details = target.locator('body').evaluate("""() => {
                    const text = id => document.getElementById(id)?.textContent?.trim() ?? null;
                    return {
                        url: location.pathname, visibility: document.visibilityState,
                        focused: document.hasFocus(), owner: text('owner-label'),
                        peers: text('peer-list'), notice: text('notice'), feedback: text('feedback'),
                        connection: text('connection-state'), revision: text('revision'),
                        save: text('save-status'), connectDisabled: document.getElementById('connect')?.disabled,
                    };
                }""", timeout=2000)
                print(f'Bridge connection failure {role}: {json.dumps(details)}', flush=True)
            except Exception as diagnostic_error:
                print(f'Bridge connection failure {role}: diagnostic unavailable: {diagnostic_error}', flush=True)
        print(f'Bridge connection page errors: {list(page_errors)}', flush=True)
        raise


def check_bridge_media_loop(browser, origin):
    context = browser.new_context(accept_downloads=True)
    errors = []
    try:
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/bridge/?session=media-loop-ui', wait_until='domcontentloaded')
        expect(page.locator('#owner-label')).to_have_text('Session owner')
        fixture = page.evaluate("""async () => {
            const {createProject} = await import('/src/core/project.js');
            const {bridgeMediaFixture} = await import('/tests/bridge-media-fixture.js');
            const project = createProject();
            project.name = 'Looping media fixture';
            project.notes = []; project.drums = [];
            project.transport.bpm = 240;
            project.transport.loopStart = 0;
            project.transport.loopEnd = 1;
            project.settings.autosave = false;
            project.settings.heartbeatTimeoutMs = 4000;
            return {project, media:Array.from(new Uint8Array(await bridgeMediaFixture()))};
        }""")
        mix = bytes(fixture['media'])
        page.locator('#project-file').set_input_files({
            'name': 'loop.daewaeb.json', 'mimeType': 'application/json',
            'buffer': json.dumps(fixture['project']).encode(),
        })
        expect(page.locator('#project-name')).to_have_value('Looping media fixture')

        def checkpoint():
            page.locator('#checkpoint').click()
            expect(page.locator('#checkpoint')).to_be_enabled()
            expect(page.locator('#save-status')).to_contain_text('Saved ')

        def save_bundle():
            with page.expect_download() as downloaded:
                page.locator('#save-bundle').click()
            data = downloaded.value.path().read_bytes()
            assert data.startswith(b'DWBRG001')
            project_length, media_length = struct.unpack_from('<II', data, 8)
            assert len(data) == 16 + project_length + media_length
            assert data[16 + project_length:] == mix
            return data, json.loads(data[16:16 + project_length])

        def export_wav():
            with page.expect_download(timeout=30000) as downloaded:
                page.locator('#export-wav').click()
            return downloaded.value.path().read_bytes()

        checkpoint()
        expect(page.locator('#migrate-recovery')).to_be_enabled()
        page.once('dialog', lambda dialog: dialog.accept())
        page.locator('#migrate-recovery').click()
        expect(page.locator('#migrate-recovery')).to_be_hidden()
        expect(page.locator('#loop')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('#attach-mix')).to_be_enabled()
        page.locator('#mix-file').set_input_files({
            'name': 'short.daewaeb-mix', 'mimeType': 'application/octet-stream', 'buffer': mix,
        })
        expect(page.locator('#notice')).to_contain_text('Mix attached.')
        expect(page.locator('#loop')).to_be_enabled()
        expect(page.locator('#save')).to_be_disabled()
        expect(page.locator('#mix-status')).to_contain_text('WAV export plays the complete mix once.')
        expect(page.locator('#export-wav')).to_have_attribute(
            'title', 'Export the complete composition and audio once, including audio outside the loop region.')
        attached, project = save_bundle()
        assert project['transport']['loop'] is True
        assert project['transport']['loopEnd'] == 1

        peer = context.new_page()
        peer.on('pageerror', lambda error: errors.append(str(error)))
        peer.goto(origin + '/mixer/?session=media-loop-ui', wait_until='domcontentloaded')
        expect(peer.locator('#connection-state')).to_have_text('Standalone')
        peer.locator('#connect').click()
        expect_bridge_connected(page, peer, page_errors=errors)
        expect(peer.locator('#loop')).to_be_enabled()
        expect(peer.locator('#loop')).to_be_checked()
        for control in ['detach', 'save-project', 'export-wav']:
            expect(peer.locator('#' + control)).to_be_disabled()

        # Use the visible region controls and keep the same exact attachment.
        page.locator('#advanced > summary').click()
        page.locator('#loop-end').fill('3')
        page.locator('#loop-end').press('Tab')
        page.locator('#loop-start').fill('1')
        page.locator('#loop-start').press('Tab')
        region = save_bundle()[1]['transport']
        assert (region['loopStart'], region['loopEnd']) == (1, 3)
        page.locator('#loop-start').fill('3')
        page.locator('#loop-start').press('Tab')
        expect(page.locator('#notice')).to_contain_text('Loop end must be after loop start.')
        expect(page.locator('#loop-start')).to_have_value('1')
        assert save_bundle()[1]['transport'] == region
        page.locator('#undo').click()
        expect(page.locator('#loop-start')).to_have_value('0')
        page.locator('#undo').click()
        expect(page.locator('#loop-end')).to_have_value('1')
        assert save_bundle()[0] == attached

        page.locator('#play').click()
        expect(page.locator('#play')).to_have_attribute('aria-pressed', 'true')
        peer.locator('#stop').click()
        expect(page.locator('#play')).to_have_attribute('aria-pressed', 'false')

        loop_wav = export_wav()
        with wave.open(io.BytesIO(loop_wav), 'rb') as audio:
            assert (audio.getnchannels(), audio.getframerate()) == (2, 44100)
            # Export includes the whole eight-beat composition, not one loop.
            assert audio.getnframes() >= 2 * 44100
            assert any(sample[0] != 0 for sample in struct.iter_unpack('<h', audio.readframes(audio.getnframes())))
        peer.locator('#loop').uncheck()
        peer.locator('#loop').press('Tab')
        expect(page.locator('#loop')).to_have_attribute('aria-pressed', 'false')
        checkpoint()
        assert export_wav() == loop_wav, 'Loop playback must not crop or repeat the complete one-pass export'
        page.locator('#undo').click()
        expect(page.locator('#loop')).to_have_attribute('aria-pressed', 'true')
        expect(peer.locator('#loop')).to_be_checked()
        page.locator('#redo').click()
        expect(page.locator('#loop')).to_have_attribute('aria-pressed', 'false')
        expect(peer.locator('#loop')).not_to_be_checked()
        page.locator('#undo').click()
        expect(page.locator('#loop')).to_have_attribute('aria-pressed', 'true')
        checkpoint()
        saved, _ = save_bundle()
        assert saved == attached, 'Undo must restore the original whole bundle, including exact source bytes'
        pair = page.evaluate("""async () => {
            const {BridgeWholeStateRecoveryStore} = await import('/src/core/bridge-project-recovery.js');
            const store = new BridgeWholeStateRecoveryStore('media-loop-ui');
            try {
                const pair = await store.read();
                return ['latest','previous'].map(which => ({
                    loop:pair[which].project.transport.loop,
                    media:Array.from(new Uint8Array(pair[which].mediaBytes)),
                }));
            } finally { await store.close(); }
        }""")
        assert [entry['loop'] for entry in pair] == [True, False]
        assert all(bytes(entry['media']) == mix for entry in pair)

        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#owner-label')).to_have_text('Session owner')
        expect(page.locator('#loop')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('#play')).to_have_attribute('aria-pressed', 'false')
        assert save_bundle()[0] == saved
        expect(peer.locator('#connection-state')).to_have_text('Bridge disconnected', timeout=8000)
        expect(peer.locator('#loop')).to_be_disabled()
        expect(peer.locator('#detach')).to_be_disabled()
        peer.locator('#connect').click()
        expect_bridge_connected(page, peer, page_errors=errors)
        expect(peer.locator('#loop')).to_be_enabled()
        expect(peer.locator('#loop')).to_be_checked()
        page.locator('#detach-mix').click()
        expect(peer.locator('#detach')).to_be_enabled()
        page.locator('#undo').click()
        expect(peer.locator('#detach')).to_be_disabled()
        assert save_bundle()[0] == saved
        page.locator('#redo').click()
        expect(peer.locator('#detach')).to_be_enabled()
        page.locator('#bundle-file').set_input_files({
            'name': 'saved.daewaeb-bridge', 'mimeType': 'application/octet-stream', 'buffer': saved,
        })
        expect(page.locator('#notice')).to_contain_text('Media bundle loaded.')
        expect(page.locator('#play')).to_have_attribute('aria-pressed', 'false')
        expect(peer.locator('#detach')).to_be_disabled()
        expect(peer.locator('#loop')).to_be_checked()
        assert save_bundle()[0] == saved
        assert not errors, errors
        print('Bridge media looping: connected controls, complete one-pass WAV, exact history/bundles and stopped native recovery: passed', flush=True)
    finally:
        context.close()
