"""Regenerate the documentation screenshots of the rack app and the standalone tools from the running pages.

    python -m pip install playwright==1.57.0 Pillow
    python -m playwright install chromium
    python scripts/capture-docs.py [--output docs/assets] [--only name,name] [--chromium PATH]

It serves the checkout with scripts/serve.mjs on a free port, drives real Chromium (no mocked pages) and writes the images:

  bridge-rack.webp      the rack, front view, three cabinets (the home page)
  bridge-rear.webp      the same rack turned to its rear: jacks and the default patch cables
  plugin-host.webp      the WebCLAP host unit with a bundled plugin loaded and its editor open
  closeup-effects.webp  the Effects tool as a close-up over the rack, linked to the session (its units are the rack's own)
  phone-rack.webp       the rack at a phone width (390x844 at 2x)
  effects-rack.png      the standalone Effects page after rendering a clip
  arranger-timeline.png the standalone Arranger page with two clips

The rack is textured, so a palette PNG of it is far over the size budget (about 300 KB at 64 colours); those images are lossy WebP.
The two flat tool pages stay indexed PNG (the wiki links them by name).

Repeatable by construction: every image starts in a fresh browser context (empty storage, default rack, session "docs"),
the audio fixtures are computed from closed-form sine/envelope formulas (no random numbers, no recordings), reduced motion is
on and animations are disabled, no audio is started for the rack views (so no meter moves), the viewport and the device pixel
ratio are fixed, the script waits for conditions of the page rather than a fixed sleep, and it keeps a frame only after two
consecutive screenshots are byte-identical. The encoders are deterministic. Measured here with Chromium 1243 and Pillow 13: three
full runs gave byte-identical files for six of the seven images; the Effects page differed in about one run in eight, by one colour
level at the anti-aliased corners of the browser's own <audio> control (raster rounding, not page state). A different Chromium or
Pillow may shift more. Each file must stay at or below 250 KB: the script fails instead of writing a larger one.

Needs Playwright with Chromium. If the pinned build is missing it falls back to any Chromium under PLAYWRIGHT_BROWSERS_PATH
(default /opt/pw-browsers) with --no-sandbox, like scripts/smoke_launch.py; --chromium names an executable explicitly.
MIT licence.
"""
import argparse
import io
import math
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import time
import wave

from PIL import Image
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from smoke_launch import launch_browser, wait_for_rack_ready  # noqa: E402

MAX_BYTES = 250_000  # "250 KB" read strictly (decimal)
SESSION = 'docs'
RACK_VIEWPORT = {'width': 1600, 'height': 1000}
TOOL_VIEWPORT = {'width': 1600, 'height': 1140}
PHONE_VIEWPORT = {'width': 390, 'height': 844}
# Tall enough that the whole plug-in host unit sits between the title bar and the dock (they overlay a shorter window).
PLUGIN_VIEWPORT = {'width': 1600, 'height': 1900}
PLUGIN_ID = 'uk.co.signalsmith.basics.reverb'
NAMES = ['bridge-rack', 'bridge-rear', 'plugin-host', 'closeup-effects', 'phone-rack', 'effects-rack', 'arranger-timeline']


def demo_clip(name, frequency, beats):
    """A reproducible mono PCM16 clip with a visible rhythmic envelope (closed-form, no random numbers)."""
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


def encode(rgb, suffix, setting):
    """One encoding attempt: an indexed PNG with `setting` colours, or a lossy WebP at quality `setting`."""
    buffer = io.BytesIO()
    if suffix == ".webp":
        rgb.save(buffer, format="WEBP", quality=setting, method=6)
    else:
        rgb.quantize(colors=setting, dither=Image.Dither.NONE).save(buffer, format="PNG", optimize=True)
    return buffer.getvalue()


def write_image(raw, output):
    """Store a screenshot as an indexed PNG or a lossy WebP (by the file name); refuse a result over the size budget."""
    settings = (90, 85, 80, 70, 60) if output.suffix == ".webp" else (256, 192, 128, 96, 64)
    with Image.open(io.BytesIO(raw)) as image:
        rgb = image.convert("RGB")
        for setting in settings:
            data = encode(rgb, output.suffix, setting)
            if len(data) <= MAX_BYTES:
                output.write_bytes(data)
                print(f"{output.name}: {rgb.width}x{rgb.height}, {'quality' if output.suffix == '.webp' else 'colours'} {setting}, {len(data) // 1024} KiB")
                return
    raise RuntimeError(f"{output.name} is over {MAX_BYTES // 1000} KB at its lowest setting; shrink the viewport or the clip")


def screenshot(target, output, tries=30, **options):
    """Screenshot `target` once the picture is still: two consecutive frames are byte-identical (hover fades, late canvas
    paints and the like have finished). Fails instead of keeping a frame caught mid-change."""
    previous = None
    for _ in range(tries):
        frame = target.screenshot(animations="disabled", caret="initial", **options)
        if frame == previous:
            write_image(frame, output)
            return
        previous = frame
        time.sleep(0.2)
    raise RuntimeError(f"{output.name}: the page did not settle to a still picture in {tries} tries")


def new_context(browser, viewport, **options):
    """A fresh profile: empty storage, a fixed locale, time zone, colour scheme and pixel ratio."""
    return browser.new_context(viewport=viewport, reduced_motion="reduce", locale="en-US", timezone_id="UTC",
                               color_scheme="dark", device_scale_factor=options.pop("scale", 1), **options)


def open_rack(context, origin):
    page = context.new_page()
    page.goto(f"{origin}/bridge/?session={SESSION}")
    wait_for_rack_ready(page)
    page.wait_for_selector(".dwb-unit")
    page.evaluate("document.fonts.ready")
    expect(page.locator("#owner-badge")).to_contain_text("owner", ignore_case=True)
    return page


def settle(page):
    """The rack has stopped flipping and moving: no `data-flipping`, two animation frames, fonts loaded."""
    page.wait_for_function("""() => { const rack = document.querySelector('.dwb-rack'); return Boolean(rack) && !rack.dataset.flipping; }""")
    page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    page.mouse.move(0, 0)


def settle_pointer(page):
    """Park the pointer in a corner (no hover state) and let two frames paint."""
    page.mouse.move(0, 0)
    page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")


def gesture(page):
    """A real click and key press, which the rack needs before it may create its AudioContext."""
    page.mouse.move(6, 6)
    page.mouse.down()
    page.mouse.up()
    page.keyboard.press("Shift")


def capture_bridge_rack(browser, origin, destination):
    context = new_context(browser, RACK_VIEWPORT)
    try:
        page = open_rack(context, origin)
        settle(page)
        expect(page.locator(".dwb-unit")).to_have_count(16)
        screenshot(page, destination / "bridge-rack.webp")
    finally:
        context.close()


def capture_bridge_rear(browser, origin, destination):
    context = new_context(browser, RACK_VIEWPORT)
    try:
        page = open_rack(context, origin)
        page.click('.dwb-dock [data-act="rear"]')
        page.wait_for_function("document.querySelector('.dwb-rack')?.dataset.view === 'rear'")
        settle(page)
        # The cable layer is drawn from the stored rack once the rear faces exist: wait for the real cable count.
        page.wait_for_function("document.querySelectorAll('.dwb-cable').length >= 20")
        screenshot(page, destination / "bridge-rear.webp")
    finally:
        context.close()


def capture_plugin_host(browser, origin, destination):
    context = new_context(browser, PLUGIN_VIEWPORT)
    try:
        page = open_rack(context, origin)
        gesture(page)
        page.wait_for_function("window.__dawRack.audio.phase === 'ready' && window.__dawRack.audio.context === 'running'", timeout=20000)
        host = page.locator('.dwb-unit[data-device="wclap"]')
        host.locator("select.c2-select").select_option(PLUGIN_ID)
        host.get_by_role("button", name="Load", exact=True).click()
        page.wait_for_function("""(id) => { const r = window.__dawRack, d = r.state.devices.find(x => x.id === 'wclap'), s = r.live.status.wclap;
            return Boolean(d && d.plugin && d.plugin.pluginId === id && s && s.state === 'ready' && !s.busy && s.name); }""",
                               arg=PLUGIN_ID, timeout=30000)
        # The unit's editor key opens the plugin's own panel ('open'), or the automatic parameter panel ('params').
        host.get_by_role("button", name=re.compile("^Open$", re.I)).click()
        page.wait_for_function("""() => ['open', 'params'].includes(window.__dawRack.live.status.wclap?.editor)""", timeout=15000)
        settle(page)
        page.wait_for_timeout(1200)  # the sandboxed editor document paints on its own schedule
        screenshot(host, destination / "plugin-host.webp")
    finally:
        context.close()


def capture_closeup(browser, origin, destination):
    context = new_context(browser, RACK_VIEWPORT)
    try:
        page = open_rack(context, origin)
        page.evaluate("window.__dawRack.openTool('eq')")
        frame = page.frame_locator(".dwb-closeup iframe")
        # The tool shows the rack's own units once its link to the session is up (the attribute scripts/rack-sync-qa.py waits on).
        expect(frame.locator("body")).to_have_attribute("data-rack-link", "connected", timeout=20000)
        expect(frame.locator("#device-rack > [data-id]")).to_have_count(3)
        settle(page)
        screenshot(page, destination / "closeup-effects.webp")
    finally:
        context.close()


def capture_phone(browser, origin, destination):
    context = new_context(browser, PHONE_VIEWPORT, scale=2, is_mobile=True, has_touch=True)
    try:
        page = open_rack(context, origin)
        settle(page)
        screenshot(page, destination / "phone-rack.webp")
    finally:
        context.close()


def capture_effects(browser, origin, destination, files):
    # The first <audio> control Chromium draws in a process differs from the later ones by a few anti-aliased pixels at the
    # rounded end of the pill, so the page is rendered once and thrown away before the picture that is kept.
    for keep in (False, True):
        context = new_context(browser, TOOL_VIEWPORT)
        try:
            page = context.new_page()
            page.goto(origin + "/effects/")
            page.locator("#fx-file").set_input_files(files[0])
            page.locator("#fx-render").click()
            expect(page.locator("#fx-download")).to_be_visible(timeout=30000)
            settle_pointer(page)
            if keep:
                screenshot(page, destination / "effects-rack.png")
        finally:
            context.close()


def capture_arranger(browser, origin, destination, files):
    context = new_context(browser, TOOL_VIEWPORT)
    try:
        page = context.new_page()
        page.goto(origin + "/arranger/")
        page.locator("#arr-import").set_input_files(files)
        expect(page.locator("#arr-info")).to_contain_text("2 clip(s)")
        # Exact sample-frame placement is a normal edit, just as in the usage guide.
        position = page.get_by_label(re.compile("Start frame", re.I)).last
        position.fill("16000")
        position.press("Tab")
        expect(page.locator("#arr-info")).to_contain_text("4.000 s")
        screenshot(page, destination / "arranger-timeline.png")
    finally:
        context.close()


def capture(origin, destination, executable, only):
    destination.mkdir(parents=True, exist_ok=True)
    files = [demo_clip("Copper pulse.wav", 110, 2), demo_clip("Glass rhythm.wav", 220, 4)]
    jobs = {
        "bridge-rack": lambda b: capture_bridge_rack(b, origin, destination),
        "bridge-rear": lambda b: capture_bridge_rear(b, origin, destination),
        "plugin-host": lambda b: capture_plugin_host(b, origin, destination),
        "closeup-effects": lambda b: capture_closeup(b, origin, destination),
        "phone-rack": lambda b: capture_phone(b, origin, destination),
        "effects-rack": lambda b: capture_effects(b, origin, destination, files),
        "arranger-timeline": lambda b: capture_arranger(b, origin, destination, files),
    }
    with sync_playwright() as pw:
        if executable:
            browser = pw.chromium.launch(executable_path=executable, args=["--no-sandbox"])
        else:
            browser = launch_browser(pw, "chromium")
        try:
            for name in NAMES:
                if name in only:
                    jobs[name](browser)
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--chromium", help="Optional path to an installed Chromium executable (launched with --no-sandbox)")
    parser.add_argument("--output", type=Path, default=ROOT / "docs/assets")
    parser.add_argument("--only", default=",".join(NAMES), help="comma separated subset of: " + ", ".join(NAMES))
    args = parser.parse_args()
    only = [name for name in args.only.split(",") if name]
    unknown = [name for name in only if name not in NAMES]
    if unknown:
        parser.error(f"unknown image name(s): {', '.join(unknown)}")
    with subprocess.Popen(["node", "scripts/serve.mjs"], cwd=ROOT,
                          env={**os.environ, "PORT": "0"}, stdout=subprocess.PIPE,
                          text=True) as server:
        try:
            line = server.stdout.readline()
            url = re.search(r"http://localhost:\d+", line)
            if not url:
                raise RuntimeError(f"Local server did not start: {line.strip()}")
            capture(url.group().replace("localhost", "127.0.0.1"), args.output, args.chromium, only)
        finally:
            server.terminate()


if __name__ == "__main__":
    main()
