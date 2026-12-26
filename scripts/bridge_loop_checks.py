"""Native Bridge loop controls, complete portable state and one-pass exports."""
from collections import deque
import io
import json
import struct
import wave

from playwright.sync_api import expect

from rack_smoke_helpers import (
    activate_button, bridge_key, bridge_lamp, close_studio, expect_notice, open_rack, open_studio, studio_history,
)


# Test-only bounded wire/lifecycle trace, retaining old-document events across reload.
# Never log project snapshots, commands or media. Print only on failure.
BRIDGE_TRACE_SCRIPT = r"""(() => {
    const NativeChannel = window.BroadcastChannel;
    if (!NativeChannel) return;
    const types = new Set(['hello', 'welcome', 'ready', 'closed', 'disconnect', 'bye', 'pulse', 'ping']);
    const trace = (event, details = {}) => {
        try {
            console.debug('DAW_BRIDGE_TRACE ' + JSON.stringify({
                event, path: location.pathname, documentStart: performance.timeOrigin,
                time: Date.now(), ...details
            }));
        } catch (_) { /* Diagnostics cannot interrupt native operations. */ }
    };
    const envelope = (direction, channel, data) => {
        if (!data || data.app !== 'daewaeb' || !types.has(data.type)) return;
        const {type, sender, epoch, to, revision} = data;
        trace(direction, {channel, type, sender, epoch, to, revision});
    };
    window.BroadcastChannel = new Proxy(NativeChannel, {
        construct(target, args, newTarget) {
            const channel = Reflect.construct(target, args, newTarget);
            if (!channel.name.startsWith('daewaeb:session:')) return channel;
            const name = channel.name;
            trace('channel-open', {channel: name});
            channel.addEventListener('message', event => envelope('receive', name, event.data));
            const send = channel.postMessage;
            channel.postMessage = function(data) {
                const result = send.call(this, data);
                envelope('send', name, data);
                return result;
            };
            const close = channel.close;
            channel.close = function() {
                const result = close.call(this);
                trace('channel-close', {channel: name});
                return result;
            };
            return channel;
        }
    });
    document.addEventListener('click', event => {
        const button = event.target?.closest?.('#connect');
        if (button) trace('connect-click', {trusted: event.isTrusted, disabled: button.disabled});
    }, true);
    // Record native Play delivery, without altering or synthesizing input.
    for (const type of ['pointerdown', 'pointerup', 'click']) {
        document.addEventListener(type, event => {
            const button = event.target?.closest?.('.dwb-unit[data-device="bridge"] .dwb-btn[data-action="play"]');
            if (button) trace('play-input', {type, trusted: event.isTrusted,
                target: event.target.tagName, disabled: button.disabled,
                lamp: button.parentElement.querySelector('.dwb-led')?.dataset.on,
                activation: navigator.userActivation?.isActive ?? null});
        }, true);
    }
    // Enable only for the reconnect gesture to keep the bounded trace useful.
    const targetSummary = target => target ? {id: target.id || null, tag: target.tagName || null,
        connect: Boolean(target.closest?.('#connect'))} : null;
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
        document.addEventListener(type, event => {
            if (!window.__dawReconnectTrace) return;
            trace('reconnect-input', {type, trusted: event.isTrusted,
                x: event.clientX, y: event.clientY, button: event.button, buttons: event.buttons,
                target: targetSummary(event.target),
                hit: targetSummary(document.elementFromPoint(event.clientX, event.clientY)),
                focused: document.hasFocus(), active: targetSummary(document.activeElement)});
        }, true);
    }
    window.__dawReconnectHitTest = () => {
        const button = document.getElementById('connect');
        if (!button) return null;
        const rect = button.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        const result = {x, y, width: rect.width, height: rect.height,
            hit: targetSummary(document.elementFromPoint(x, y)),
            focused: document.hasFocus(), active: targetSummary(document.activeElement),
            disabled: button.disabled, hidden: button.hidden};
        trace('reconnect-hit-test', result);
        return result;
    };
    for (const type of ['pagehide', 'pageshow']) {
        window.addEventListener(type, event => trace(type, {persisted: event.persisted}));
    }
    document.addEventListener('visibilitychange', () => trace('visibility', {state: document.visibilityState}));
})();"""

def expect_bridge_connected(owner, peer, timeout=5000, page_errors=(), connection_trace=()):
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
                        focused: document.hasFocus(), owner: text('owner-badge'),
                        peers: text('peer-list'), notice: document.querySelector('.dwb-tray')?.textContent?.trim().slice(0, 512), feedback: text('feedback'),
                        connection: text('connection-state'), revision: text('revision'),
                        save: text('save-status'), connectDisabled: document.getElementById('connect')?.disabled,
                    };
                }""", timeout=2000)
                print(f'Bridge connection failure {role}: {json.dumps(details)}', flush=True)
            except Exception as diagnostic_error:
                print(f'Bridge connection failure {role}: diagnostic unavailable: {diagnostic_error}', flush=True)
        print(f'Bridge connection page errors: {list(page_errors)}', flush=True)
        for entry in connection_trace:
            print('Bridge connection trace: ' + entry, flush=True)
        raise


def play_with_diagnostics(owner, peer, page_errors=(), connection_trace=()):
    """Preserve the native Play assertion and capture bounded state only on failure."""
    try:
        owner.bring_to_front()
        bridge_key(owner, 'play').click()
        expect(bridge_lamp(owner, 'play')).to_have_attribute('data-on', '1')
    except Exception:
        for role, target in [('owner', owner), ('peer', peer)]:
            try:
                details = target.locator('body').evaluate("""() => {
                    const text = id => document.getElementById(id)?.textContent?.trim().slice(0, 512) ?? null;
                    const play = document.querySelector('.dwb-unit[data-device="bridge"] .dwb-btn[data-action="play"]');
                    const lamp = play?.parentElement.querySelector('.dwb-led');
                    return {
                        visibility: document.visibilityState, focused: document.hasFocus(),
                        active: document.activeElement?.id || null,
                        activation: navigator.userActivation?.isActive ?? null,
                        owner: text('owner-badge'), connection: text('connection-state'),
                        notice: document.querySelector('.dwb-tray')?.textContent?.trim().slice(0, 512), feedback: text('feedback'),
                        transport: text('transport-state'), position: text('position'),
                        engine: text('engine-state'), sampleRate: text('sample-rate'),
                        playDisabled: play?.getAttribute('aria-disabled') ?? null,
                        playLamp: lamp?.dataset.on ?? null,
                    };
                }""", timeout=2000)
                print(f'Bridge Play failure {role}: {json.dumps(details)}', flush=True)
            except Exception as diagnostic_error:
                print(f'Bridge Play failure {role}: diagnostic unavailable: {str(diagnostic_error)[:512]}', flush=True)
        print(f'Bridge Play page errors: {json.dumps([str(e)[:512] for e in list(page_errors)[-32:]])}', flush=True)
        for entry in list(connection_trace)[-256:]:
            print('Bridge Play trace: ' + str(entry)[:2048], flush=True)
        raise


def check_bridge_media_loop(browser, origin):
    context = browser.new_context(accept_downloads=True)
    errors = []
    connection_trace = deque(maxlen=256)

    def collect_trace(role, message):
        if message.text.startswith('DAW_BRIDGE_TRACE '):
            connection_trace.append(role + ' ' + message.text.removeprefix('DAW_BRIDGE_TRACE '))

    try:
        context.add_init_script(BRIDGE_TRACE_SCRIPT)
        page = context.new_page()
        page.on('console', lambda message: collect_trace('owner', message))
        page.on('pageerror', lambda error: errors.append(str(error)))
        open_rack(page, origin, session='media-loop-ui')
        # Count actual renders, not a fixed sleep that could pass without ticking. A stopped rack writes nothing, so a
        # render shows only in the readings it took; twelve are more than a second, in which every unit is painted again.
        label_stability = page.evaluate("""() => new Promise(resolve => {
            const bridge = document.querySelector('.dwb-unit[data-device="bridge"]');
            const label = bridge.querySelector('.dwb-cell:has(> .dwb-btn[data-action="play"]) .dwb-legend');
            const node = label.firstChild;
            let ticks = 0, live = window.__dawRack.live;
            const finish = () => {
                clearInterval(watch); clearTimeout(timer);
                resolve({ticks, stable: node !== null && label.firstChild === node});
            };
            const watch = setInterval(() => {
                if (window.__dawRack.live === live) return;
                live = window.__dawRack.live;
                if (++ticks >= 12) finish();
            }, 10);
            const timer = setTimeout(finish, 10000);
        })""")
        assert label_stability['ticks'] >= 12, 'Bridge stats timer did not tick twelve times'
        assert label_stability['stable'], 'Unchanged Play label replaced its text node during stats rendering'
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
        open_studio(page)
        expect(page.locator('#open')).to_be_enabled()
        page.locator('#project-file').set_input_files({
            'name': 'loop.daewaeb.json', 'mimeType': 'application/json',
            'buffer': json.dumps(fixture['project']).encode(),
        })
        expect(page.locator('#project-name')).to_have_value('Looping media fixture')

        def checkpoint():
            activate_button(page.locator('#checkpoint'))
            expect(page.locator('#checkpoint')).to_be_enabled()
            expect(page.locator('#save-status')).to_contain_text('Saved ')

        def save_bundle():
            with page.expect_download() as downloaded:
                activate_button(page.locator('#save-bundle'))
            data = downloaded.value.path().read_bytes()
            assert data.startswith(b'DWBRG001')
            project_length, media_length = struct.unpack_from('<II', data, 8)
            assert len(data) == 16 + project_length + media_length
            assert data[16 + project_length:] == mix
            return data, json.loads(data[16:16 + project_length])

        def export_wav():
            with page.expect_download(timeout=30000) as downloaded:
                activate_button(page.locator('#export-wav'))
            return downloaded.value.path().read_bytes()

        checkpoint()
        expect(page.locator('#migrate-recovery')).to_be_enabled()
        page.once('dialog', lambda dialog: dialog.accept())
        activate_button(page.locator('#migrate-recovery'))
        expect(page.locator('#migrate-recovery')).to_be_hidden()
        expect(bridge_key(page, 'loop')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('#attach-mix')).to_be_enabled()
        page.locator('#mix-file').set_input_files({
            'name': 'short.daewaeb-mix', 'mimeType': 'application/octet-stream', 'buffer': mix,
        })
        expect_notice(page, 'Mix attached.')
        expect(bridge_key(page, 'loop')).to_be_enabled()
        expect(page.locator('#save')).to_be_disabled()
        expect(page.locator('#mix-status')).to_contain_text('WAV export plays the complete mix once.')
        expect(page.locator('#export-wav')).to_have_attribute(
            'title', 'Export the complete composition and audio once, including audio outside the loop region.')
        attached, project = save_bundle()
        assert project['transport']['loop'] is True
        assert project['transport']['loopEnd'] == 1

        peer = context.new_page()
        peer.on('console', lambda message: collect_trace('peer', message))
        peer.on('pageerror', lambda error: errors.append(str(error)))
        peer.goto(origin + '/mixer/?session=media-loop-ui', wait_until='domcontentloaded')
        expect(peer.locator('#connection-state')).to_have_text('Standalone')
        peer.locator('#connect').click()
        expect_bridge_connected(page, peer, page_errors=errors, connection_trace=connection_trace)
        expect(peer.locator('#loop')).to_be_enabled()
        expect(peer.locator('#loop')).to_be_checked()
        for control in ['detach', 'save-project', 'export-wav']:
            expect(peer.locator('#' + control)).to_be_disabled()

        # Use the visible region controls and keep the same exact attachment.
        page.locator('#loop-end').fill('3')
        page.locator('#loop-end').press('Tab')
        page.locator('#loop-start').fill('1')
        page.locator('#loop-start').press('Tab')
        region = save_bundle()[1]['transport']
        assert (region['loopStart'], region['loopEnd']) == (1, 3)
        page.locator('#loop-start').fill('3')
        page.locator('#loop-start').press('Tab')
        expect_notice(page, 'Loop end must be after loop start.')
        expect(page.locator('#loop-start')).to_have_value('1')
        assert save_bundle()[1]['transport'] == region
        studio_history(page, 'undo')
        expect(page.locator('#loop-start')).to_have_value('0')
        studio_history(page, 'undo')
        expect(page.locator('#loop-end')).to_have_value('1')
        assert save_bundle()[0] == attached

        close_studio(page)
        play_with_diagnostics(page, peer, page_errors=errors, connection_trace=connection_trace)
        peer.bring_to_front()
        peer.locator('#stop').click()
        expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '0')

        open_studio(page)
        loop_wav = export_wav()
        with wave.open(io.BytesIO(loop_wav), 'rb') as audio:
            assert (audio.getnchannels(), audio.getframerate()) == (2, 44100)
            # Export includes the whole eight-beat composition, not one loop.
            assert audio.getnframes() >= 2 * 44100
            assert any(sample[0] != 0 for sample in struct.iter_unpack('<h', audio.readframes(audio.getnframes())))
        peer.locator('#loop').uncheck()
        peer.locator('#loop').press('Tab')
        expect(bridge_key(page, 'loop')).to_have_attribute('aria-pressed', 'false')
        checkpoint()
        assert export_wav() == loop_wav, 'Loop playback must not crop or repeat the complete one-pass export'
        studio_history(page, 'undo')
        expect(bridge_key(page, 'loop')).to_have_attribute('aria-pressed', 'true')
        expect(peer.locator('#loop')).to_be_checked()
        studio_history(page, 'redo')
        expect(bridge_key(page, 'loop')).to_have_attribute('aria-pressed', 'false')
        expect(peer.locator('#loop')).not_to_be_checked()
        studio_history(page, 'undo')
        expect(bridge_key(page, 'loop')).to_have_attribute('aria-pressed', 'true')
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
        expect(page.locator('#owner-badge')).to_have_text('Session owner')
        expect(bridge_key(page, 'loop')).to_have_attribute('aria-pressed', 'true')
        expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '0')
        open_studio(page)
        assert save_bundle()[0] == saved
        expect(peer.locator('#connection-state')).to_have_text('Bridge disconnected', timeout=8000)
        expect(peer.locator('#loop')).to_be_disabled()
        expect(peer.locator('#detach')).to_be_disabled()
        # The owner download/reload can leave the peer without native input focus.
        # Activate the peer explicitly; still require a real pointer click and handshake.
        peer.bring_to_front()
        reconnect = peer.locator('#connect')
        expect(reconnect).to_be_visible()
        expect(reconnect).to_be_enabled()
        expect(reconnect).to_have_text('Reconnect')
        # A real input blur schedules syncProject. Unchanged reconnect state
        # must not replace its text node during a native activation gesture.
        stable = peer.evaluate("""async () => {
            const input = document.getElementById('metronome');
            const button = document.getElementById('connect');
            input.focus();
            if (document.activeElement !== input) return false;
            const text = button.firstChild;
            button.focus();
            if (document.activeElement !== button) return false;
            await new Promise(resolve => setTimeout(resolve, 0));
            const unchanged = text !== null && button.firstChild === text;
            // Restore the original focused input before the real pointer click.
            input.focus();
            return unchanged && document.activeElement === input;
        }""")
        assert stable, 'Unchanged reconnect label replaced during input blur'
        # Trace input on both documents: WebKit may route a gesture to a different page.
        for target in (page, peer):
            target.evaluate('window.__dawReconnectTrace = true')
        reconnect.scroll_into_view_if_needed()
        hit = peer.evaluate('window.__dawReconnectHitTest()')
        assert hit is not None, 'Reconnect control disappeared before native input'
        reconnect_clicks = sum('peer ' in entry and '"event":"connect-click"' in entry
                               and '"trusted":true' in entry for entry in connection_trace)
        # Position the real pointer before the same actionability-checked click.
        # No force, synthetic click, fallback activation, or second attempt.
        try:
            peer.mouse.move(hit['x'], hit['y'])
            reconnect.click()
        except Exception:
            for entry in connection_trace:
                print('Bridge connection trace: ' + entry, flush=True)
            raise
        expect_bridge_connected(page, peer, page_errors=errors, connection_trace=connection_trace)
        assert sum('peer ' in entry and '"event":"connect-click"' in entry
                   and '"trusted":true' in entry for entry in connection_trace) > reconnect_clicks, 'Missing trusted reconnect click'
        for target in (page, peer):
            target.evaluate('window.__dawReconnectTrace = false')
        expect(peer.locator('#loop')).to_be_enabled()
        expect(peer.locator('#loop')).to_be_checked()
        activate_button(page.locator('#detach-mix'))
        expect(peer.locator('#detach')).to_be_enabled()
        studio_history(page, 'undo')
        expect(peer.locator('#detach')).to_be_disabled()
        assert save_bundle()[0] == saved
        studio_history(page, 'redo')
        expect(peer.locator('#detach')).to_be_enabled()
        expect(page.locator('#open-bundle')).to_be_enabled()
        page.locator('#bundle-file').set_input_files({
            'name': 'saved.daewaeb-bridge', 'mimeType': 'application/octet-stream', 'buffer': saved,
        })
        expect_notice(page, 'Media bundle loaded.')
        expect(bridge_lamp(page, 'play')).to_have_attribute('data-on', '0')
        expect(peer.locator('#detach')).to_be_disabled()
        expect(peer.locator('#loop')).to_be_checked()
        assert save_bundle()[0] == saved
        assert not errors, errors
        print('Bridge media looping: connected controls, complete one-pass WAV, exact history/bundles and stopped native recovery: passed', flush=True)
    finally:
        context.close()
