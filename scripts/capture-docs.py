"""Capture the running workspaces for the README and Wiki using synthetic audio."""
import argparse
import io
import math
import os
from pathlib import Path
import re
import struct
import subprocess
import wave

from PIL import Image
from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]


def demo_clip(name, frequency, beats):
    """Make a reproducible mono PCM16 clip with a visible rhythmic envelope."""
    rate = 16000
    data = bytearray()
    for frame in range(rate * 3):
        t = frame / rate
        phase = (t * beats) % 1
        envelope = min(1, phase * 70) * math.exp(-4 * phase)
        tone = math.sin(2 * math.pi * frequency * t)
        data.extend(struct.pack("<h", round(14000 * envelope * tone)))
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        wav.writeframes(data)
    return {"name": name, "mimeType": "audio/wav", "buffer": out.getvalue()}


def screenshot(page, output):
    # An indexed PNG keeps the hardware panels legible in Markdown previews.
    raw = page.screenshot(animations="disabled")
    with Image.open(io.BytesIO(raw)) as image:
        image.convert("RGB").quantize(colors=256, dither=Image.Dither.NONE).save(output, optimize=True)


def capture(origin, destination, executable):
    destination.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=executable)
        try:
            ctx = browser.new_context(viewport={"width": 1600, "height": 1140},
                                      reduced_motion="reduce", locale="en-US")
            bridge = ctx.new_page()
            bridge.goto(origin + "/bridge/?session=studio")
            expect(bridge.locator("#owner-label")).to_have_text("Session owner")
            piano = ctx.new_page()
            piano.goto(origin + "/piano-roll/?session=studio")
            piano.locator("#connect").click()
            expect(piano.locator("#connection-state")).to_have_text("Bridge connected")
            mixer = ctx.new_page()
            mixer.goto(origin + "/mixer/?session=studio")
            mixer.locator("#connect").click()
            expect(mixer.locator("#connection-state")).to_have_text("Bridge connected")
            expect(bridge.locator("#connected-count")).to_contain_text("2")
            screenshot(bridge, destination / "bridge-rack.png")

            arranger = ctx.new_page()
            arranger.goto(origin + "/arranger/")
            files = [demo_clip("Copper pulse.wav", 110, 2), demo_clip("Glass rhythm.wav", 220, 4)]
            arranger.locator("#arr-import").set_input_files(files)
            expect(arranger.locator("#arr-info")).to_contain_text("2 clip(s)")
            # Exact sample-frame placement is a normal edit, just as in the usage guide.
            position = arranger.get_by_label(re.compile("Start frame", re.I)).last
            position.fill("16000")
            position.press("Tab")
            expect(arranger.locator("#arr-info")).to_contain_text("4.000 s")
            screenshot(arranger, destination / "arranger-timeline.png")

            effects = ctx.new_page()
            effects.goto(origin + "/effects/")
            effects.locator("#fx-file").set_input_files(files[0])
            effects.locator("#fx-render").click()
            expect(effects.locator("#fx-download")).to_be_visible(timeout=30000)
            screenshot(effects, destination / "effects-rack.png")
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chromium", help="Optional path to an installed Chromium executable")
    parser.add_argument("--output", type=Path, default=ROOT / "docs/assets")
    args = parser.parse_args()
    with subprocess.Popen(["node", "scripts/serve.mjs"], cwd=ROOT,
                          env={**os.environ, "PORT": "0"}, stdout=subprocess.PIPE,
                          text=True) as server:
        try:
            line = server.stdout.readline()
            url = re.search(r"http://localhost:\d+", line)
            if not url:
                raise RuntimeError(f"Local server did not start: {line.strip()}")
            capture(url.group(), args.output, args.chromium)
        finally:
            server.terminate()


if __name__ == "__main__":
    main()
