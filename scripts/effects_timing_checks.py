"""Native Drift delay timing, effect order, cancellation and live/offline agreement (issue #77).

    python scripts/effects_timing_checks.py [chromium|firefox|webkit]

`check_effects_timing(browser, origin)` drives the real /effects/ route, renderEffectsWav and the live rack adapter.
Every expected sample comes from an oracle written here, never from the product's own delay code.
"""
import argparse
import io
import os
import queue
import re
import struct
import subprocess
import threading
import time
import wave
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
WORKER = 'drift-delay-worker.js'
SLOW = 30000

# Helpers shared by the page scripts. `oracle` is the brute-force recurrence over full double-precision history:
#   wet[n] = (1-a)*(x[n-m] + f*wet[n-m]) + a*(x[n-m-1] + f*wet[n-m-1])
LIBRARY = r"""
const { renderEffectsWav } = await import(origin + '/src/core/effects-render.js');
const { encodeWav } = await import(origin + '/src/core/synthesis.js');
const { decodePcm16Wav } = await import(origin + '/src/core/media.js');
const CODE = 1 / 32768;
const delay = (params, id = 'd') => ({ id, kind: 'delay', bypassed: false,
    params: { time: 50, feedback: 0.5, width: 1, mix: 1, ...params } });
const compressor = { id: 'c', kind: 'compressor', bypassed: false,
    params: { threshold: -30, ratio: 6, attack: 5, release: 80 } };
const layoutOf = devices => ({ version: 1, devices, chain: devices.map(d => d.id) });
// pcm16Input: samples that came out of a PCM16 file go back into one unchanged.
const toWav = (channels, rate) => encodeWav({ sampleRate: rate, length: channels[0].length,
    numberOfChannels: channels.length, getChannelData: i => channels[i] }, { pcm16Input: true });
const pcm = async (channels, rate) => decodePcm16Wav(await toWav(channels, rate).arrayBuffer()).channels;
const render = async (channels, rate, devices, options) => {
    const result = await renderEffectsWav(toWav(channels, rate), layoutOf(devices), options);
    const audio = decodePcm16Wav(await result.processed.arrayBuffer());
    if (audio.sampleRate !== rate || audio.channels.length !== channels.length ||
        audio.channels[0].length !== channels[0].length) throw new Error('rate, channel count or length changed');
    return audio.channels;
};
const oracle = (channels, rate, { time, feedback, width, mix }) => {
    const frames = channels[0].length, D = time * rate / 1000, m = Math.floor(D), a = D - m;
    const wet = channels.map(x => {
        const w = new Float64Array(frames);
        const at = n => (n < 0 ? 0 : x[n] + feedback * w[n]);
        for (let n = 0; n < frames; n++) w[n] = (1 - a) * at(n - m) + a * at(n - m - 1);
        return w;
    });
    return channels.map((x, c) => Float64Array.from(x, (v, n) => {
        const own = wet[c][n], other = wet[wet.length - 1 - c][n];
        return (1 - mix) * v + mix * (wet.length === 2 ? (1 + width) / 2 * own + (1 - width) / 2 * other : own);
    }));
};
const largest = (actual, expected) => {
    let error = 0;
    actual.forEach((channel, c) => channel.forEach((v, n) => {
        const want = Math.max(-1, Math.min(1, expected[c][n]));
        error = Math.max(error, Math.abs(v - want));
    }));
    return error;
};
const echoes = (channel, floor = 0.004) => { const at = []; channel.forEach((v, n) => { if (Math.abs(v) > floor) at.push(n); }); return at; };
const noise = (frames, seed, level = 0.3) => { let s = seed; return Float32Array.from({ length: frames }, () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s / 4294967296 * 2 - 1) * level; }); };
"""


def in_page(page, origin, body, **values):
    """Run an async function body in the page with LIBRARY, `origin` and the keyword values in scope."""
    names = ', '.join(['origin', *values])
    return page.evaluate('async ({' + names + '}) => {' + LIBRARY + body + '}', {'origin': origin, **values})


def impulse_wav(rate, frames, channels=1, value=-16384):
    output = io.BytesIO()
    with wave.open(output, 'wb') as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(struct.pack(f'<{channels}h', *([value] * channels)) + bytes(2 * channels * (frames - 1)))
    return output.getvalue()


def check_offline(page, origin):
    result = in_page(page, origin, r"""
        let cases = 0, worst = 0;
        for (const rate of [8000, 44100, 48000]) for (const count of [1, 2]) for (const feedback of [0, 0.5]) {
            const step = rate / 20, frames = step * 7 + 100;
            const input = Array.from({ length: count }, (_, c) => {
                const x = new Float32Array(frames); x[c * 7] = -0.5; return x; });
            const output = await render(input, rate, [delay({ feedback })]);
            output.forEach((channel, c) => {
                const at = echoes(channel), want = (feedback ? [1, 2, 3, 4, 5, 6, 7] : [1]).map(k => c * 7 + k * step);
                if (JSON.stringify(at) !== JSON.stringify(want)) throw new Error(
                    `${rate} Hz, ${count} ch, feedback ${feedback}, channel ${c}: echoes at ${at}, expected ${want}`);
            });
            worst = Math.max(worst, largest(output, oracle(input, rate, delay({ feedback }).params)));
            cases++;
        }
        // Dense input, fractional delay, every parameter in play.
        for (const [rate, count, params] of [
            [44100, 2, { time: 333.33, feedback: 0.7, width: 0.3, mix: 0.6 }],
            [44100, 1, { time: 50.01, feedback: 0.9, mix: 0.5 }],
            [48000, 2, { time: 1200, feedback: 0.35, width: 0, mix: 1 }],
            [22050, 2, { time: 50, feedback: 0.5, width: 0.5, mix: 0.4 }],
        ]) {
            const input = await pcm(Array.from({ length: count }, (_, c) => noise(rate * 3, 77 + c, 0.1)), rate);
            const device = delay(params);
            worst = Math.max(worst, largest(await render(input, rate, [device]), oracle(input, rate, device.params)));
            cases++;
        }
        return { cases, worst: worst / CODE };
    """)
    assert result['cases'] == 16 and result['worst'] <= 2, result
    print('Effects timing offline: exact echo positions for feedback 0/0.5, mono/stereo, 8/44.1/48 kHz, fractional and '
          f'dense oracle ({result["cases"]} renders, worst {result["worst"]:.2f} PCM codes): passed', flush=True)


def check_order(page, origin):
    result = in_page(page, origin, r"""
        const rate = 48000, input = await pcm([noise(rate, 5, 0.6), noise(rate, 6, 0.6)], rate);
        const press = async channels => {
            const context = new OfflineAudioContext(channels.length, rate, rate);
            const buffer = context.createBuffer(channels.length, rate, rate);
            channels.forEach((x, c) => buffer.copyToChannel(Float32Array.from(x), c));
            const source = context.createBufferSource(), node = context.createDynamicsCompressor();
            source.buffer = buffer;
            node.threshold.value = -30; node.knee.value = 0; node.ratio.value = 6;
            node.attack.value = 0.005; node.release.value = 0.08;
            source.connect(node); node.connect(context.destination); source.start();
            const out = await context.startRendering();
            return channels.map((_, c) => out.getChannelData(c));
        };
        const device = delay({ time: 70, feedback: 0.6, width: 0.4, mix: 0.5 });
        const first = await render(input, rate, [device, compressor]);
        const last = await render(input, rate, [compressor, device]);
        // +12 dB and -12 dB equalizers cancel exactly, but only if the audio between the three stages keeps its headroom.
        const eq = (id, gain) => ({ id, kind: 'eq', bypassed: false, params: { low: gain, mid: gain, high: gain } });
        const around = await render(input, rate, [eq('up', 12), device, eq('down', -12)]);
        return { around: largest(around, oracle(input, rate, device.params)) / CODE,
                 first: largest(first, await press(oracle(input, rate, device.params))) / CODE,
                 last: largest(last, oracle(await press(input), rate, device.params)) / CODE,
                 apart: largest(first, last) / CODE };
    """)
    assert result['first'] <= 3 and result['last'] <= 3 and result['apart'] > 100, result
    assert result['around'] <= 3, result
    print('Effects timing order: delay->compressor and compressor->delay match their own references, headroom kept '
          'between stages: passed', flush=True)


# Records what each real worker did; behaviour is unchanged.
# `clickAtFirstStage` names a button to press as soon as the worker has done its first stage. A press from outside the
# page can come after the whole render on a slow machine.
WATCH_WORKERS = """(() => {
    const Native = Worker;
    window.workerLog = [];
    window.clickAtFirstStage = null;
    window.Worker = class extends Native {
        constructor(url, options) {
            super(url, options);
            this.entry = { url: String(url), stages: 0, finished: false, terminated: 0 };
            window.workerLog.push(this.entry);
            this.addEventListener('message', ({ data }) => {
                if ('stage' in data) this.entry.stages++;
                if (data.channels) this.entry.finished = true;
                if (this.entry.stages && window.clickAtFirstStage) {
                    const button = document.querySelector(window.clickAtFirstStage);
                    button.scrollIntoView({ block: 'center' });
                    const box = button.getBoundingClientRect();
                    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
                    window.clickReached = !button.disabled && button.contains(hit);
                    window.clickAtFirstStage = null;
                    button.click();
                }
            });
        }
        terminate() { this.entry.terminated++; super.terminate(); }
    };
})()"""


def check_route(browser, origin):
    """The real page: exact echoes in the download, Cancel, retry, and no stale result after a rack change."""
    params = {'time': 50, 'feedback': 0.5, 'width': 1, 'mix': 1}
    long = {'time': 1200, 'feedback': 0.9, 'width': 0.5, 'mix': 0.5}
    context = browser.new_context(accept_downloads=True)
    errors = []
    try:
        context.add_init_script(WATCH_WORKERS)
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/effects/', wait_until='domcontentloaded')

        def open_rack(devices):
            layout = {'version': 1, 'view': 'front', 'devices': devices, 'chain': [d['id'] for d in devices]}
            page.evaluate("layout => localStorage.setItem('daewaeb:effects-layout:v1', JSON.stringify(layout))", layout)
            page.reload(wait_until='domcontentloaded')
            expect(page.locator('[data-id="d0"]')).to_be_visible(timeout=SLOW)

        def stopped(renders):
            """Every render so far used one worker; the latest was terminated before it could finish."""
            log = page.evaluate('() => window.workerLog')
            assert len(log) == renders and all(WORKER in entry['url'] and entry['terminated'] == 1 for entry in log), log
            assert not log[-1]['finished'] and log[-1]['stages'] < 12, log[-1]
            deadline = time.monotonic() + 5
            while page.workers and time.monotonic() < deadline:
                page.wait_for_timeout(50)
            assert not page.workers, 'a terminated worker must go away'

        cancel, start = page.locator('#fx-cancel'), page.locator('#fx-render')
        status, download = page.locator('#fx-status'), page.locator('#fx-download')
        open_rack([{'id': 'd0', 'kind': 'delay', 'bypassed': False, 'params': params}])
        expect(cancel).to_be_disabled()
        page.locator('#fx-file').set_input_files({'name': 'impulse.wav', 'mimeType': 'audio/wav', 'buffer': impulse_wav(48000, 24000)})
        start.click()
        expect(download).to_be_visible(timeout=SLOW)
        expect(cancel).to_be_disabled()
        with page.expect_download() as saved:
            download.click()
        with wave.open(str(saved.value.path()), 'rb') as wav:
            assert (wav.getnchannels(), wav.getframerate(), wav.getnframes()) == (1, 48000, 24000)
            samples = struct.unpack('<24000h', wav.readframes(24000))
        peaks = [n for n, v in enumerate(samples) if abs(v) > 50]
        assert peaks == [2400 * k for k in range(1, 10)], f'echo positions {peaks}'
        log = page.evaluate('() => window.workerLog')
        assert len(log) == 1 and WORKER in log[0]['url'] and log[0]['finished'] and log[0]['terminated'] == 1, log

        def press_during_render(selector):
            page.evaluate('selector => { window.clickAtFirstStage = selector; }', selector)
            start.click()
            page.wait_for_function('() => window.clickAtFirstStage === null', timeout=SLOW * 2)
            assert page.evaluate('window.clickReached'), f'A pointer cannot press {selector} during a render'

        # Twelve delays over the longest stereo file: a render of many stages.
        open_rack([{'id': f'd{i}', 'kind': 'delay', 'bypassed': False, 'params': long} for i in range(12)])
        page.locator('#fx-file').set_input_files({'name': 'long.wav', 'mimeType': 'audio/wav', 'buffer': impulse_wav(48000, 48000 * 58, 2)})
        press_during_render('#fx-cancel')
        expect(status).to_contain_text('cancelled', timeout=SLOW)
        expect(start).to_be_enabled(timeout=SLOW)
        expect(cancel).to_be_disabled()
        expect(download).to_be_hidden()
        stopped(1)

        # A rack change while rendering fences the result and releases the worker; nothing is published.
        press_during_render('[data-id="d3"] [data-action="bypass"]')
        expect(start).to_be_enabled(timeout=SLOW)
        stopped(2)
        expect(download).to_be_hidden()
        expect(status).to_contain_text('Render the selected WAV')

        start.click()
        expect(download).to_be_visible(timeout=SLOW * 2)
        expect(status).to_contain_text('Rendered 11 built-in effect')
        log = page.evaluate('() => window.workerLog')
        assert len(log) == 3 and log[-1]['finished'] and log[-1]['terminated'] == 1 and not page.workers, log
        assert not errors, errors
        print('Effects timing route: exact 2,400-frame echoes, Cancel, retry, superseded render and worker release: passed', flush=True)
    finally:
        context.close()


def check_live(page, origin):
    result = in_page(page, origin, r"""
        const { createDelayAdapter } = await import(origin + '/src/rack/audio/adapters/effect-delay.js');
        const rate = 48000;
        const play = async (channels, params, setup = async () => {}) => {
            const context = new OfflineAudioContext(2, channels[0].length, rate);
            const buffer = context.createBuffer(channels.length, channels[0].length, rate);
            channels.forEach((x, c) => buffer.copyToChannel(x, c));
            const source = context.createBufferSource();
            source.buffer = buffer;
            const release = await setup(context, 'before');
            const adapter = createDelayAdapter(context, { params });
            source.connect(adapter.inputs.in); adapter.outputs.out.connect(context.destination); source.start();
            if (setup.length < 2) await adapter.whenEngineReady();
            else await setup(context, 'after', adapter, release);
            const out = await context.startRendering();
            const engine = adapter.readTelemetry().engine;
            adapter.dispose();
            return { engine, channels: [out.getChannelData(0), out.getChannelData(1)] };
        };
        // Exact spacing and agreement with the offline render of the same audio.
        const click = new Float32Array(rate / 2); click[0] = -0.5;
        const params = delay().params;
        const stereo = await pcm([noise(rate, 11, 0.2), noise(rate, 12, 0.2)], rate);
        const busy = { time: 90, feedback: 0.6, width: 0.3, mix: 0.6 };
        const live = await play([click], params), dense = await play(stereo, busy);
        const plain = await play([click], params, async context => {
            Object.defineProperty(context, 'audioWorklet', { value: undefined }); });
        const wanted = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(k => k * 2400).filter(n => n < click.length);
        const report = { engine: live.engine, fallback: plain.engine, firstFallbackEcho: echoes(plain.channels[0])[0],
            spacing: live.channels.map(channel => echoes(channel, 0.001)), wanted,
            agreement: largest(dense.channels, await render(stereo, rate, [delay(busy)])) / CODE };
        // Swap in the middle of audible audio: hold the module back until 0.2 s have rendered (needs offline suspend).
        if (typeof OfflineAudioContext.prototype.suspend === 'function') {
            const held = (at, during) => async (context, phase, adapter, release) => {
                if (phase === 'before') {
                    const add = context.audioWorklet.addModule.bind(context.audioWorklet);
                    // Chromium 143 crashes when the first worklet node joins an offline render that began without a
                    // worklet, so start with an empty module. The app never suspends an offline render.
                    const empty = URL.createObjectURL(new Blob([''], { type: 'text/javascript' }));
                    await add(empty);
                    URL.revokeObjectURL(empty);
                    let open; const gate = new Promise(resolve => { open = resolve; });
                    context.audioWorklet.addModule = url => gate.then(() => add(url));
                    return open;
                }
                context.suspend(at).then(() => during(adapter, release))
                    .catch(error => { report.swapError = String(error); }).then(() => context.resume());
            };
            const steady = [new Float32Array(rate).fill(0.25)];
            const swap = async (adapter, release) => {
                report.beforeSwap = adapter.readTelemetry().engine; release(); await adapter.whenEngineReady(); };
            for (const [name, params] of [['dry', { mix: 0 }], ['wet', { mix: 1 }]]) {
                const run = await play(steady, { time: 50, feedback: 0, width: 1, ...params }, held(0.2, swap));
                const tail = run.channels[0].subarray(4800);
                report[name] = { engine: run.engine, error: Math.max(...tail.map(v => Math.abs(v - 0.25))) };
            }
            const pair = [new Float32Array(rate)]; pair[0][7200] = 0.5; pair[0][19200] = 0.5;
            const across = await play(pair, params, held(0.2, swap));
            // The click before the swap still echoes, once per pass; the later one repeats every 2,400 frames.
            report.before = echoes(across.channels[0]).filter(n => n < 19200);
            report.after = [21600, 24000, 26400].map(n => across.channels[0][n]);
            const gone = await play(steady, { time: 50, feedback: 0.9, width: 1, mix: 0.5 }, held(0.2, async (adapter, release) => {
                adapter.dispose(); release(); await adapter.whenEngineReady(); }));
            report.disposed = Math.max(...gone.channels.flatMap(channel => [...channel.subarray(rate / 5 + 256)].map(Math.abs)));
            // Every control moves at once under a sine: no sample-to-sample step beyond the wave's own slope (plus the fades').
            const tone = [Float32Array.from({ length: rate }, (_, n) => 0.4 * Math.sin(2 * Math.PI * 220 * n / rate))];
            const moved = await play(tone, { time: 420, feedback: 0.3, width: 1, mix: 0.2 }, async (context, phase, adapter) => {
                if (phase === 'before') return;
                await adapter.whenEngineReady();
                context.suspend(0.6).then(() => {
                    for (const [id, value] of [['time', 60], ['mix', 0.9], ['feedback', 0.8], ['width', 0]]) adapter.params[id](value);
                    context.resume();
                });
            });
            report.step = 0;
            for (let n = 28000; n < 34000; n++) report.step = Math.max(report.step, Math.abs(moved.channels[0][n] - moved.channels[0][n - 1]));
        }
        return report;
    """)
    assert result['engine'] == 'worklet' and result['fallback'] == 'native', result
    assert result['spacing'] == [result['wanted']] * 2, result['spacing']
    assert result['firstFallbackEcho'] == 2400, result['firstFallbackEcho']
    assert result['agreement'] <= 2, result['agreement']
    assert 'swapError' not in result, result['swapError']
    if 'dry' in result:
        assert result['beforeSwap'] == 'native', result
        for name in ('dry', 'wet'):
            assert result[name]['engine'] == 'worklet' and result[name]['error'] < 1e-5, result[name]
        assert result['before'][0] == 9600 and len(result['before']) <= 5, result['before']
        assert [round(v, 4) for v in result['after']] == [0.5, 0.25, 0.125], result['after']
        assert result['disposed'] == 0, result['disposed']
        assert result['step'] < 0.05, result['step']
        extra = ', click-free swap and control moves, dispose during load'
    else:
        extra = ' (no OfflineAudioContext.suspend here: swap cases not run)'
    print(f'Effects timing live: worklet repeats every 2,400 frames, matches offline within {result["agreement"]:.2f} PCM codes, '
          f'native fallback reported{extra}: passed', flush=True)


def check_effects_timing(browser, origin):
    context = browser.new_context()
    try:
        page = context.new_page()
        page.goto(origin + '/effects/', wait_until='domcontentloaded')
        check_offline(page, origin)
        check_order(page, origin)
        check_live(page, origin)
    finally:
        context.close()
    check_route(browser, origin)


def serve():
    child = subprocess.Popen(['node', 'scripts/serve.mjs'], cwd=ROOT, env={**os.environ, 'PORT': '0'},
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = queue.Queue()
    threading.Thread(target=lambda: [lines.put(line) for line in child.stdout], daemon=True).start()
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try:
            match = re.search(r'http://localhost:(\d+)', lines.get(timeout=1))
        except queue.Empty:
            continue
        if match:
            return child, f'http://127.0.0.1:{match.group(1)}'
    child.terminate()
    raise RuntimeError('The local server did not start.')


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('browser', nargs='?', default='chromium', choices=['chromium', 'firefox', 'webkit'])
    parser.add_argument('--origin', help='check an already running site, e.g. http://127.0.0.1:4174/d-w-b')
    args = parser.parse_args()
    child, origin = (None, args.origin.rstrip('/')) if args.origin else serve()
    try:
        with sync_playwright() as playwright:
            browser = getattr(playwright, args.browser).launch()
            try:
                check_effects_timing(browser, origin)
            finally:
                browser.close()
    finally:
        if child:
            child.terminate()
            child.wait(timeout=10)


if __name__ == '__main__':
    main()
