"""Browser launch helper shared by the smoke scripts.

CI installs the exact Playwright-pinned builds, so the default launch always succeeds there. On a workstation where
the pinned Chromium build is missing, fall back to any other Chromium found in PLAYWRIGHT_BROWSERS_PATH (default
/opt/pw-browsers) with --no-sandbox, so the same checks still run.
"""
import os
from pathlib import Path


# WebKit on Linux paints through OpenGL. Without a graphics card that is emulated on the CPU, and a page that redraws
# often (a running recording, a playing rack) leaves clicks waiting for seconds. This makes WebKit paint on the CPU itself.
WEBKIT_ENV = {'WEBKIT_SKIA_ENABLE_CPU_RENDERING': '1'}


def chromium_fallbacks():
    """Installed Chromium executables, newest build first, full builds before headless shells."""
    root = Path(os.environ.get('PLAYWRIGHT_BROWSERS_PATH') or '/opt/pw-browsers')
    full = sorted(root.glob('chromium-*/chrome-linux*/chrome'), reverse=True)
    shells = sorted(root.glob('chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell'), reverse=True)
    return full + shells


def launch_browser(playwright, name):
    """Launch `name` with the pinned build; for chromium only, fall back to another installed build."""
    browser_type = getattr(playwright, name)
    options = {'env': {**WEBKIT_ENV, **os.environ}} if name == 'webkit' else {}
    explicit = os.environ.get('DAW_BROWSER_EXECUTABLE')
    if explicit:
        launched = browser_type.launch(executable_path=explicit, **options)
        print(f'Explicit local {name}: {explicit} ({launched.version}); not the CI-pinned build', flush=True)
        return launched
    try:
        return browser_type.launch(**options)
    except Exception as error:  # noqa: BLE001 - any launch failure may mean a missing pinned build
        if name != 'chromium':
            raise
        for path in chromium_fallbacks():
            try:
                launched = browser_type.launch(executable_path=str(path), args=['--no-sandbox'])
                print(f'pinned Chromium unavailable ({str(error).splitlines()[0][:100]}); using {path}', flush=True)
                return launched
            except Exception:  # noqa: BLE001 - try the next candidate
                continue
        raise
