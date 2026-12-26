"""Reproducible Float32 negative controls for the rack's live-silence oracle.

    python scripts/live_silence_checks.py [chromium|firefox|webkit]

The production test's TAP peak scanner and LIVE_SILENCE_PREDICATE are imported,
not copied. Only the analyser's data-copy boundary is supplied with known samples.
This checks the measurement oracle, not live DSP, physical output, or whether a
real analyser/clock is attached. check_live_page retains those separate guards.
"""
import argparse
import json

from playwright.sync_api import sync_playwright

from rack_mix_checks import LIVE_SILENCE_FLOOR, LIVE_SILENCE_PREDICATE, TAP
from smoke_launch import launch_browser

# Values become real Float32 samples before the production peak scanner reads
# them. Expected outcomes are fixed independently of the predicate or floor.
CASES = (
    ('zero', '0', True),
    ('observed Firefox residue', '1.7681436903063175e-16', True),
    ('below floor', '1e-13', True),
    ('floor', '1e-12', True),
    ('just above floor', '1.0001e-12', False),
    ('1e-11 leakage', '1e-11', False),
    ('1e-10 leakage', '1e-10', False),
    ('one PCM16 LSB', '0.000030517578125', False),
    ('positive click', '0.03', False),
    ('negative leakage', '-1e-9', False),
    ('NaN', 'NaN', False),
    ('positive infinity', 'Infinity', False),
    ('negative infinity', '-Infinity', False),
)


def check_live_silence_oracle(browser, origin=None):
    context = browser.new_context()
    try:
        page = context.new_page()
        page.goto(origin + '/README.md' if origin else 'about:blank')
        page.evaluate(TAP)
        rows = []
        for name, signal, expected in CASES:
            # Exercise the actual TAP scanner, including its abs/max handling of
            # negative and nonfinite samples. This fake does not claim audio.
            page.evaluate('''signal => {
              window.__mixTap.analyser = {
                getFloatTimeDomainData(data) {
                  data.fill(0);
                  data[137] = Number(signal);
                }
              };
            }''', signal)
            accepted = page.evaluate(LIVE_SILENCE_PREDICATE, LIVE_SILENCE_FLOOR)
            peak = page.evaluate('String(window.__mixTap.peak())')
            assert accepted is expected, {
                'case': name, 'signal': signal, 'measured_peak': peak,
                'accepted': accepted, 'expected': expected,
                'floor': LIVE_SILENCE_FLOOR,
            }
            rows.append({'case': name, 'measured_peak': peak, 'accepted': accepted})
        print('Live silence oracle: 13/13 Float32 fixture controls passed against '
              'the production TAP scanner and predicate; no live-audio claim', flush=True)
        print(json.dumps({'browser': browser.version, 'floor': LIVE_SILENCE_FLOOR,
                          'cases': rows}), flush=True)
        return rows
    finally:
        context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium', 'firefox', 'webkit'],
                        nargs='?', default='firefox')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        browser = launch_browser(playwright, args.browser)
        try:
            check_live_silence_oracle(browser)
        finally:
            browser.close()
