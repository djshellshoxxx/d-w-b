"""Autosave and undo with a large attached mix on the real Bridge page.

Attaches a 60 second stereo mix, then checks by behaviour and never by timing: saving a project edit decodes no audio
and writes no audio to IndexedDB, moving a stem keeps every earlier note step in the undo history, undo returns the
original package byte for byte, and a new page restores the saved state exactly. A second check removes a stored mix and
expects the Bridge to stay closed, to say so and to offer the intact project without it.
"""
import argparse

from playwright.sync_api import expect, sync_playwright

from rack_smoke_helpers import SLOW, activate_button, close_studio, expect_notice, open_rack, open_studio

SESSION = 'media-autosave'
NOTE_EDITS = 12
STEM_MOVES = ['0.9', '0.8', '0.7']  # Three whole copies of the package would not fit into the undo history.

# Counts what a decode and a save do on this page. Records are committed only when their transaction completes.
OBSERVE = """(() => {
  const seen = window.__media = {samples: 0, copies: 0, largestWrite: 0, audioReads: 0, saves: 0};
  const large = 1 << 20;
  const {getInt16} = DataView.prototype, {slice} = ArrayBuffer.prototype, {put, get} = IDBObjectStore.prototype;
  ArrayBuffer.prototype.slice = function (...args) {
    const copy = slice.apply(this, args);
    if (copy.byteLength > large) seen.copies++;
    return copy;
  };
  const size = value => value instanceof ArrayBuffer ? value.byteLength
    : value && typeof value === 'object' ? Object.values(value).reduce((sum, item) => sum + size(item), 0) : 0;
  const combined = store => store.transaction.db.name === 'daewaeb-bridge-combined';
  IDBObjectStore.prototype.put = function (value, key) {
    if (combined(this)) {
      seen.largestWrite = Math.max(seen.largestWrite, size(value));
      if (value?.token) this.transaction.addEventListener('complete', () => { seen.saves++; });
    }
    return put.call(this, value, key);
  };
  IDBObjectStore.prototype.get = function (key) {
    const request = get.call(this, key);
    if (combined(this)) request.addEventListener('success', () => { if (size(request.result) > large) seen.audioReads++; });
    return request;
  };
  // The decoder reads one Int16 per sample. Counting them is slow, so only a watched save does.
  const count = function (at, little) { seen.samples++; return getInt16.call(this, at, little); };
  seen.watch = on => {
    DataView.prototype.getInt16 = on ? count : getInt16;
    if (on) Object.assign(seen, {samples: 0, copies: 0, largestWrite: 0, audioReads: 0});
    const {saves, watch, ...work} = seen;
    return on ? saves : work;
  };
})()"""

ATTACH = """async () => {
  const {encodeMediaMix} = await import('/src/core/media-mix.js');
  const rate = 48000, frames = rate * 60, bytes = new ArrayBuffer(44 + frames * 4), view = new DataView(bytes);
  const text = (at, value) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, bytes.byteLength - 8, true); text(8, 'WAVEfmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 2, true); view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true); view.setUint16(32, 4, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, frames * 4, true);
  const pcm = new Int16Array(bytes, 44);
  for (let i = 0; i < pcm.length; i++) pcm[i] = (i * 7919) % 6000 - 3000;
  const mix = encodeMediaMix({name: 'Long mix', masterGain: 1,
    tracks: [{id: 'long', name: 'Long stem', gain: 1, pan: 0, mute: false, solo: false, bytes}]});
  const transfer = new DataTransfer(), input = document.querySelector('#mix-file');
  transfer.items.add(new File([mix], 'long.daewaeb-mix'));
  input.files = transfer.files;
  input.dispatchEvent(new Event('change'));
  return digest(mix);
}"""

# What recovery holds, read through the page's own store: the project and a digest of the mix of each generation.
STORED = """async session => {
  const {BridgeCombinedStore} = await import('/src/core/bridge-combined-store.js');
  const store = new BridgeCombinedStore(session);
  try {
    const {latest, previous} = await store.readPair(), entry = async item => item &&
      {project: item.bundle.project, media: item.bundle.mediaBytes && await digest(item.bundle.mediaBytes)};
    return {latest: await entry(latest), previous: await entry(previous)};
  } finally { await store.close(); }
}"""

DIGEST = """window.digest = async bytes => bytes.byteLength + ':' + Array.from(
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('')"""


def read_bundle(page, path):
    """Hand a downloaded bundle back to the page and look at what is in it."""
    page.evaluate("""() => {
        document.querySelector('#saved-bundle')?.remove();
        document.body.append(Object.assign(document.createElement('input'), {type: 'file', id: 'saved-bundle'}));
    }""")
    page.locator('#saved-bundle').set_input_files(path)
    return page.evaluate("""async () => {
        const {readBridgeBundle} = await import('/src/core/bridge-bundle.js');
        const {project, mediaBytes} = await readBridgeBundle(document.querySelector('#saved-bundle').files[0], {audio: false});
        return {project, media: mediaBytes && await digest(mediaBytes)};
    }""")


def check_media_autosave(browser, origin):
    context = browser.new_context(accept_downloads=True)
    context.add_init_script(DIGEST)
    context.add_init_script(OBSERVE)
    problems = []
    context.on('page', lambda opened: opened.on('pageerror', lambda error: problems.append(str(error))))
    try:
        page = context.new_page()
        open_rack(page, origin, session=SESSION)
        rack = lambda script, value=None: page.evaluate('value => { const r = window.__dawRack; ' + script + ' }', value)
        depth = lambda: rack('return r.undoDepth.project;')

        def saved(action):
            """Run one edit and wait until the save it causes is committed. Returns what that save did."""
            before = page.evaluate('() => window.__media.watch(true)')
            action()
            page.wait_for_function('before => window.__media.saves > before', arg=before, timeout=SLOW)
            expect(page.locator('#save-status')).to_contain_text('Saved ', timeout=SLOW)
            return page.evaluate('() => window.__media.watch(false)')

        open_studio(page)
        activate_button(page.locator('#checkpoint'))
        expect(page.locator('#save-status')).to_contain_text('Saved ', timeout=SLOW)
        page.once('dialog', lambda dialog: dialog.accept())
        activate_button(page.locator('#migrate-recovery'))
        expect(page.locator('#attach-mix')).to_be_enabled(timeout=SLOW)
        attached = page.evaluate(ATTACH)
        expect(page.locator('#media-controls')).to_be_visible(timeout=2 * SLOW)
        expect(page.locator('#save-status')).to_contain_text('Saved ', timeout=2 * SLOW)

        # Each of these saves changes the project only.
        edits = [{'type': 'settings.set', 'values': {'autosaveMs': 500}}, {'type': 'project.rename', 'name': 'Renamed'}]
        for command in edits:
            work = saved(lambda: rack('return r.editProject(value);', command))
            print(f'project-only autosave, {attached.split(":")[0]} byte mix:', work, flush=True)
            assert work['samples'] == 0, f'the save decoded {work["samples"]} audio samples'
            assert work['copies'] == 0 and work['audioReads'] == 0, f'the save copied or read the audio: {work}'
            assert 0 < work['largestWrite'] < 1 << 20, f'the save wrote the audio again: {work}'

        start = depth()
        for index in range(NOTE_EDITS):
            assert rack("""const notes = r.project.notes, added = {...notes[0], id: 'extra-' + value, pitch: 48 + value};
                return r.editProject({type: 'notes.set', notes: [...notes, added]});""", index)
        assert depth() == start + NOTE_EDITS, depth()
        notes = rack('return r.project.notes.length;')
        fader = page.locator('#media-track-0-gain')
        for index, gain in enumerate(STEM_MOVES):
            expect(fader).to_be_enabled(timeout=SLOW)
            move = lambda: fader.evaluate("""(element, value) => {
                element.value = value;
                element.dispatchEvent(new Event('input', {bubbles: true}));
                element.dispatchEvent(new Event('change', {bubbles: true}));
            }""", gain)
            saved(move) if gain == STEM_MOVES[-1] else move()
            before = start + NOTE_EDITS + index
            page.wait_for_function('before => window.__dawRack.undoDepth.project !== before', arg=before, timeout=SLOW)
            assert depth() == before + 1, f'stem move {index + 1} left {depth()} undo steps'

        # Another page reads exactly what this one shows, stem moves included.
        stored = page.evaluate(STORED, SESSION)
        assert stored['latest']['project'] == rack('return r.project;'), stored['latest']['project']['name']
        assert stored['latest']['media'] and stored['latest']['media'] != attached, stored['latest']['media']
        other = context.new_page()
        other.goto(origin + '/README.md', wait_until='domcontentloaded')
        assert other.evaluate(STORED, SESSION) == stored
        other.close()

        undo = lambda: page.evaluate('() => window.__dawRack.undo()')
        assert all(undo() for _ in STEM_MOVES)
        assert rack('return r.project.notes.length;') == notes
        saved(lambda: [undo() for _ in range(NOTE_EDITS)])
        assert depth() == start and rack('return r.project.notes.length;') == notes - NOTE_EDITS
        final = page.evaluate(STORED, SESSION)
        assert final['latest']['media'] == attached, 'undo did not return the attached package byte for byte'
        project = rack('return r.project;')
        close_studio(page)
        page.close()

        page = context.new_page()
        open_rack(page, origin, session=SESSION)
        open_studio(page)
        expect(page.locator('#media-controls')).to_be_visible(timeout=2 * SLOW)
        assert rack('return r.project;') == project
        with page.expect_download() as download:
            activate_button(page.locator('#save-bundle'))
        restored = read_bundle(page, download.value.path())
        assert restored == {'project': project, 'media': attached}, restored['media']
        assert not problems, problems
    finally:
        context.close()
    print('Autosave with an attached mix: no decode, copy or rewrite of the audio for project edits, exact restore, '
          'undo steps kept across stem moves: passed', flush=True)


# A record as a project edit leaves it, both generations with the one stored mix, or as Detach mix does, only the previous
# one with it, and then that mix is gone.
LOSE_MIX = """async ({session, latestHasMix}) => {
  const {BridgeCombinedStore} = await import('/src/core/bridge-combined-store.js');
  const {encodeBridgeBundle} = await import('/src/core/bridge-bundle.js');
  const {createProject} = await import('/src/core/project.js');
  const {bridgeMediaFixture} = await import('/tests/bridge-media-fixture.js');
  const store = new BridgeCombinedStore(session), media = await bridgeMediaFixture(), named = name => ({...createProject(), name});
  await store.initializePair(encodeBridgeBundle(named('Newer'), latestHasMix ? media : null), encodeBridgeBundle(named('Older'), media));
  const db = await store.database(), tx = db.transaction(store.storeName, 'readwrite'), records = tx.objectStore(store.storeName);
  await new Promise((resolve, reject) => {
    records.getAllKeys().onsuccess = event => { for (const key of event.target.result) if (key.startsWith(session + '/')) records.delete(key); };
    tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
  });
  await store.close();
}"""

# Every key and value of the database, comparable.
CONTENTS = """async () => {
  const {BridgeCombinedStore} = await import('/src/core/bridge-combined-store.js');
  const store = new BridgeCombinedStore('any'), db = await store.database();
  const all = await new Promise((resolve, reject) => {
    const tx = db.transaction(store.storeName), records = tx.objectStore(store.storeName);
    const keys = records.getAllKeys(), values = records.getAll();
    tx.oncomplete = () => resolve([keys.result, values.result]); tx.onabort = () => reject(tx.error);
  });
  await store.close();
  return JSON.stringify(all, (key, value) => value instanceof ArrayBuffer ? Array.from(new Uint8Array(value)) : value);
}"""


def check_media_rescue(browser, origin):
    context = browser.new_context(accept_downloads=True)
    context.add_init_script(DIGEST)
    try:
        page = context.new_page()
        page.goto(origin + '/README.md', wait_until='domcontentloaded')
        page.evaluate(LOSE_MIX, {'session': 'media-rescue', 'latestHasMix': True})
        before = page.evaluate(CONTENTS)
        open_rack(page, origin, session='media-rescue', owner=False)
        expect(page.locator('#owner-badge')).to_have_text('Viewer (read-only)', timeout=SLOW)
        expect_notice(page, 'was not opened. This page is read-only.')
        expect_notice(page, 'could not be read from browser storage. The project itself is intact and nothing was changed.')
        open_studio(page)
        expect(page.locator('#rescue-latest')).to_be_visible(timeout=SLOW)
        for which, name in (('latest', 'Newer'), ('previous', 'Older')):
            with page.expect_download() as download:
                activate_button(page.locator('#rescue-' + which))
            assert download.value.suggested_filename == f'daewaeb-recovery-{which}-without-mix.daewaeb-bridge'
            rescued = read_bundle(page, download.value.path())
            assert [rescued['project']['name'], rescued['media']] == [name, None], rescued
        close_studio(page)
        # The download took the place of the reason. Asking again gets the same reason again, and no other one.
        page.locator('.dwb-tray__toggle').click()
        answer = page.locator('.dwb-tray__list li').filter(has_text='The project itself is intact')
        expect(answer).to_have_count(0)
        page.locator('.dwb-tray__list').get_by_role('button', name='Claim control').click()
        expect(answer).to_have_count(1, timeout=SLOW)
        refused = page.evaluate("() => window.__dawRack.dispatch({type: 'setParam', id: 'bridge', param: 'tempo', value: 97})")
        assert refused['ok'] is False and 'was not opened' in refused['error'], refused
        said = page.evaluate('() => window.__dawRack.tray.map(entry => entry.message)')
        assert not [message for message in said if 'nother Bridge page' in message], f'no other page is open: {said}'
        assert page.evaluate(CONTENTS) == before, 'the rescue changed the stored record'

        # Only the previous project lost its mix: the session opens, and says so before a save replaces that project.
        page.goto(origin + '/README.md', wait_until='domcontentloaded')
        page.evaluate(LOSE_MIX, {'session': 'media-previous', 'latestHasMix': False})
        open_rack(page, origin, session='media-previous')
        expect_notice(page, 'failed to read the audio mix of the previous project "Older". The next save replaces that project')
        open_studio(page)
        expect(page.locator('#previous-time')).to_have_text('Audio mix cannot be read', timeout=SLOW)
        expect(page.locator('#previous-name')).to_have_text('Older')
        expect(page.locator('#rescue-note')).to_contain_text('The next save replaces it')
        expect(page.locator('#rescue-latest')).to_be_hidden()
        with page.expect_download() as download:
            activate_button(page.locator('#rescue-previous'))
        rescued = read_bundle(page, download.value.path())
        assert [rescued['project']['name'], rescued['media']] == ['Older', None], rescued
        page.evaluate("() => window.__dawRack.dispatch({type: 'setParam', id: 'bridge', param: 'tempo', value: 97})")
        expect(page.locator('#previous-name')).to_have_text('Newer', timeout=SLOW)
        expect(page.locator('#rescue-previous')).to_be_hidden()
    finally:
        context.close()
    print('Lost mix: Bridge stays closed and says so, intact projects downloaded without it, nothing written; opens and says so '
          'when only the previous project lost it: passed', flush=True)


if __name__ == '__main__':
    from smoke_launch import launch_browser
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'], nargs='?', default='chromium')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = launch_browser(playwright, args.browser)
        try:
            check_media_autosave(browser, args.origin)
            check_media_rescue(browser, args.origin)
        finally:
            browser.close()
