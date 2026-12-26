"""Local recovery after a transient storage failure, in a real browser with native IndexedDB.

One injected quota failure per tool: the page says so, does not retry by itself, saves again with the next edit (or
take), and a reopened page shows the latest state. Also: the 'dwb-flush' request the rack sends before a close-up goes
away, a failed partial recording that must not lock Start, and Stop on an audio context that was already suspended.
Capture uses a real AudioWorklet and a synthetic MediaStream; this is no microphone or speaker qualification.
"""
import argparse
import io
import struct
import wave

from playwright.sync_api import expect, sync_playwright

# Count writes per database and let the test fail exactly one of them.
STORAGE = """(() => {
  const put = IDBObjectStore.prototype.put;
  window.recoveryWrites = {};
  window.failNextWrite = null;
  IDBObjectStore.prototype.put = function(...args) {
    const name = this.transaction.db.name;
    window.recoveryWrites[name] = (window.recoveryWrites[name] || 0) + 1;
    if (window.failNextWrite === name) {
      window.failNextWrite = null;
      throw new DOMException('Injected quota', 'QuotaExceededError');
    }
    return put.apply(this, args);
  };
})()"""
MICROPHONE = """(() => {
  const create = AudioContext.prototype.createMediaStreamSource;
  AudioContext.prototype.createMediaStreamSource = function(stream) { window.captureContext = this; return create.call(this, stream); };
  // On the prototype: WebKit may collect the navigator.mediaDevices object, and what was set on it is gone with it.
  Object.defineProperty(MediaDevices.prototype, 'getUserMedia', {configurable: true, value: async () => {
    const context = new AudioContext(), oscillator = context.createOscillator(), destination = context.createMediaStreamDestination();
    window.inputContext = context;
    oscillator.connect(destination); oscillator.start(); await context.resume();
    return destination.stream;
  }});
})()"""
STORED_TAKES = """async () => {
  const {RecorderRecoveryStore} = await import('/src/core/recorder-recovery.js');
  const {RecorderDraftStore} = await import('/src/core/recorder-draft.js');
  const takes = new RecorderRecoveryStore(), drafts = new RecorderDraftStore();
  try { return {take: (await takes.read()).take?.frames ?? null, partial: (await drafts.read()).take?.frames ?? null}; }
  finally { await takes.close(); await drafts.close(); }
}"""


def clip():
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(8000)
        audio.writeframes(struct.pack('<h', 4096) * 8000)
    return {'name': 'Clip.wav', 'mimeType': 'audio/wav', 'buffer': out.getvalue()}


def fill(selector):
    def edit(page, value):
        page.locator(selector).fill(value)
        page.locator(selector).press('Tab')
    return edit


def trim(page, value):
    page.locator('#editor-end').fill(value)
    page.locator('#editor-trim').click()


# path, database, import field, status line, its text after a save, edit, three values, how the page shows a value
TOOLS = [
    ('/audio-editor/', 'daewaeb-editor-recovery', '#editor-file', '#editor-recovery-state', 'Local editor recovery saved.', trim,
     ('4000', '3000', '2000'), lambda page, value: expect(page.locator('#editor-info')).to_contain_text(f' {value} frames')),
    ('/mixer/?media=1', 'daewaeb-media-recovery', '#media-import', '#media-recovery-state', 'Local media recovery saved.', fill('#media-name'),
     ('First edit', 'Second edit', 'Third edit'), lambda page, value: expect(page.locator('#media-name')).to_have_value(value)),
    ('/arranger/', 'daewaeb-arranger-recovery', '#arr-import', '#arr-recovery', 'Local recovery saved.', fill('#arr-start-0'),
     ('100', '200', '300'), lambda page, value: expect(page.locator('#arr-start-0')).to_have_value(value)),
]


def open_page(context, errors, url, *scripts):
    page = context.new_page()
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('dialog', lambda dialog: dialog.accept())
    for script in scripts:
        page.add_init_script(script)
    page.goto(url, wait_until='domcontentloaded')
    return page


def check_editing_tool(browser, origin, tool):
    path, database, field, status, saved, edit, values, shows = tool
    context, errors = browser.new_context(), []
    try:
        page = open_page(context, errors, origin + path, STORAGE)
        expect(page.locator(field)).to_be_enabled(timeout=15000)
        page.locator(field).set_input_files(clip())
        expect(page.locator(status)).to_contain_text(saved, timeout=15000)
        page.evaluate('name => { recoveryWrites[name] = 0; failNextWrite = name; }', database)
        edit(page, values[0])
        expect(page.locator(status)).to_contain_text('storage is full. The next edit will try again.', timeout=15000)
        page.wait_for_timeout(700)
        assert page.evaluate('name => recoveryWrites[name]', database) == 1, path + ' must not retry without a new edit'
        edit(page, values[1])
        expect(page.locator(status)).to_contain_text(saved, timeout=15000)
        page.close(run_before_unload=False)
        reopened = open_page(context, errors, origin + path)
        shows(reopened, values[1])
        reopened.close(run_before_unload=False)

        # The rack's side of the contract: ask the embedded page to save, wait for it, then remove the frame at once.
        rack = open_page(context, errors, origin + '/recorder/')
        rack.evaluate("""src => { const frame = document.createElement('iframe'); frame.id = 'closeup';
          frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:9999'; frame.src = src; document.body.append(frame); }""", path)
        frame = rack.frame_locator('#closeup')
        shows(frame, values[1])
        # Hold the page's own save timer, so that only the request can save the last edit.
        rack.evaluate("document.querySelector('#closeup').contentWindow.setTimeout = () => 0")
        edit(frame, values[2])
        waited = rack.evaluate("""async () => {
          const frame = document.querySelector('#closeup'), waits = [];
          frame.contentWindow.dispatchEvent(new CustomEvent('dwb-flush', {detail: {waitUntil: promise => waits.push(promise)}}));
          await Promise.all(waits); frame.remove(); return waits.length;
        }""")
        # The arranger starts saving with the edit itself and may be done already.
        assert waited == 1 or database == 'daewaeb-arranger-recovery', waited
        rack.close(run_before_unload=False)
        reopened = open_page(context, errors, origin + path)
        shows(reopened, values[2])
        assert not errors, errors
        print(f'{path}: one quota failure, no retry loop, next edit saved and reopened; flush before removal ({waited} pending) kept the latest edit: passed', flush=True)
    finally:
        context.close()


def record(page, seconds):
    expect(page.locator('#rec-start')).to_be_enabled(timeout=15000)
    page.locator('#rec-start').click()
    expect(page.locator('#rec-state')).to_have_text('Recording', timeout=15000)
    page.wait_for_function("seconds => parseFloat(document.querySelector('#rec-progress').textContent.split('· ')[1] || '0') >= seconds", arg=seconds, timeout=30000)


def discard_partial(page):
    """On a slow machine a short take reaches 1 s. The page then keeps its partial copy, and Start locked, until the user
    decides about it. Returns whether there was one."""
    page.wait_for_function("() => ['#rec-start', '#rec-draft-discard'].some(id => !document.querySelector(id).disabled)", timeout=15000)
    partial = page.locator('#rec-draft-discard').is_enabled()
    if partial:
        page.locator('#rec-draft-discard').click()
    return partial


def check_recorder_retry(browser, origin):
    context, errors = browser.new_context(), []
    try:
        page = open_page(context, errors, origin + '/recorder/', STORAGE, MICROPHONE)
        expect(page.locator('#rec-state')).to_contain_text('Ready.')
        page.evaluate("failNextWrite = 'daewaeb-recorder-recovery'")
        record(page, .2)
        page.locator('#rec-stop').click()
        expect(page.locator('#rec-recovery')).to_contain_text('The next take will try again.', timeout=15000)
        discard_partial(page)
        record(page, .4)
        page.locator('#rec-stop').click()
        expect(page.locator('#rec-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        take = page.locator('#rec-take').inner_text()
        page.close(run_before_unload=False)
        page = open_page(context, errors, origin + '/recorder/', STORAGE, MICROPHONE)
        expect(page.locator('#rec-recovery')).to_contain_text('Recovered last locally saved take.')
        assert page.locator('#rec-take').inner_text() == take
        print('Recorder: one quota failure, the next take is saved and reopened: passed', flush=True)

        # A later partial checkpoint fails, the finished take is saved: Start stays usable and no stale partial is left.
        record(page, 1.2)
        expect(page.locator('#rec-draft-status')).to_contain_text('Active recovery saved:', timeout=15000)
        page.evaluate("failNextWrite = 'daewaeb-recorder-draft'")
        expect(page.locator('#rec-draft-status')).to_contain_text('Active recovery not updated:', timeout=20000)
        page.evaluate("""() => { window.flushed = []; dispatchEvent(new CustomEvent('dwb-flush', {detail: {waitUntil: promise => flushed.push(promise)}})); }""")
        assert page.evaluate('flushed.length') == 0
        expect(page.locator('#rec-state')).to_have_text('Recording')
        # Stop and ask at once, as the rack does when the close-up is closed right after Stop.
        stored = page.evaluate("""async read => {
          document.querySelector('#rec-stop').click();
          dispatchEvent(new CustomEvent('dwb-flush', {detail: {waitUntil: promise => flushed.push(promise)}}));
          await Promise.all(flushed);
          return {waits: flushed.length, status: document.querySelector('#rec-recovery').textContent, ...await (0, eval)(read)()};
        }""", '(' + STORED_TAKES + ')')
        frames = int(page.locator('#rec-take').inner_text().split()[0])
        assert stored == {'waits': 1, 'status': 'Local recovery saved. Download a separate WAV backup.', 'take': frames, 'partial': None}, stored
        expect(page.locator('#rec-draft-status')).to_have_text('No active recovery pending.')
        expect(page.locator('#rec-start')).to_be_enabled()
        print('Recorder: failed partial checkpoint leaves Start usable, flush waits for the stopped take only: passed', flush=True)

        # Stop in the same task as the suspension, before any statechange event or watchdog tick.
        record(page, .3)
        result = page.evaluate("""async () => {
          let events = 0;
          captureContext.addEventListener('statechange', () => events++);
          await captureContext.suspend();
          const seen = events;
          document.querySelector('#rec-stop').click();
          return {seen, state: document.querySelector('#rec-state').textContent, feedback: document.querySelector('#rec-feedback').textContent};
        }""")
        assert result['state'] == 'Recording interrupted; captured portion retained.', result
        assert 'interrupted. ' in result['feedback'] or 'finalization. ' in result['feedback'], result
        expect(page.locator('#rec-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        assert not errors, errors
        print(f"Recorder: Stop on a suspended context (statechange events before Stop: {result['seen']}) is reported as interrupted: passed", flush=True)
    finally:
        context.close()


def check_recovery_retry(browser, origin):
    for tool in TOOLS:
        check_editing_tool(browser, origin, tool)
    check_recorder_retry(browser, origin)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'])
    parser.add_argument('--origin', required=True)
    parser.add_argument('--executable')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        options = {'executable_path': args.executable} if args.executable else {}
        browser = getattr(playwright, args.browser).launch(**options)
        try:
            check_recovery_retry(browser, args.origin)
        finally:
            browser.close()
