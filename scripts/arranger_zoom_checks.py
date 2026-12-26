"""Read-only Zoom to selected clip, including far offsets and one-frame clips.

Uses native controls and constant PCM fixtures. This qualifies the frame-based
viewport only; musical bar/beat positions and physical touch remain separate.
"""
import argparse
import os
from pathlib import Path
import re
import subprocess

from playwright.sync_api import expect, sync_playwright
from smoke_launch import launch_browser
from arranger_inspector_checks import _clip, _save, _delay_arranger_recovery

ROOT=Path(__file__).resolve().parents[1]
FRAMED="""index => {
  const clip=document.getElementById('arr-clip-'+index),r=clip.getBoundingClientRect(),t=clip.parentElement.getBoundingClientRect();
  return {left:r.left,right:r.right,width:r.width,trackLeft:t.left,trackRight:t.right,overflow:document.documentElement.scrollWidth>innerWidth};
}"""


def _framed(page,index):
    box=page.evaluate(FRAMED,index)
    assert box['width']>0 and box['left']>=box['trackLeft']-1.5 and box['right']<=box['trackRight']+1.5,box
    assert not box['overflow'],box
    expect(page.locator('#arr-view-start')).to_be_disabled()
    expect(page.locator('#arr-view')).to_have_value('selection')


def _zoom(page,index):
    page.locator('#arr-select-'+str(index)).click()
    page.locator('#arr-zoom-selection').click()
    expect(page.locator('#arr-zoom-selection')).to_be_focused()
    _framed(page,index)


def check_arranger_zoom(browser,origin):
    for width in [1280,320]:
        context=browser.new_context(viewport={'width':width,'height':900},accept_downloads=True)
        try:
            page,errors=context.new_page(),[]
            page.on('pageerror',lambda error:errors.append(str(error)))
            _delay_arranger_recovery(page)
            page.goto(origin+'/arranger/',wait_until='domcontentloaded')
            expect(page.locator('#arr-import')).to_be_enabled(timeout=15000)
            assert page.locator('#arr-controls').evaluate('el=>!el.disabled')
            expect(page.locator('#arr-zoom-selection')).to_be_disabled()
            page.locator('#arr-import').set_input_files([_clip('Near.wav'),_clip('Far.wav')])
            expect(page.locator('#arr-start-1')).to_have_value('0')
            page.locator('#arr-start-1').fill('472000');page.locator('#arr-start-1').press('Tab')
            before=_save(page)
            for cycle in range(40):
                _zoom(page,cycle%2)
                expect(page.locator('#arr-inspector-title')).to_have_text('Selected clip: '+('Near.wav' if cycle%2==0 else 'Far.wav'))
            expect(page.locator('#arr-view-status')).to_have_text('Visible timeline: 58.800–60.000 s')
            assert _save(page)==before,'repeated view actions changed the portable project'
            page.locator('#arr-undo').click()
            expect(page.locator('#arr-start-1')).to_have_value('0')
            _framed(page,1)
            page.locator('#arr-redo').click()
            expect(page.locator('#arr-start-1')).to_have_value('472000')
            _framed(page,1)
            page.locator('#arr-clear-selection').click()
            expect(page.locator('#arr-view')).to_have_value('fit')
            expect(page.locator('#arr-view-status')).to_have_text('Visible timeline: 0.000–60.000 s')
            expect(page.locator('#arr-zoom-selection')).to_be_disabled()
            # A single source frame at either timeline endpoint remains a finite, bounded viewport.
            page.locator('#arr-trim-to-0').fill('1');page.locator('#arr-trim-apply-0').click()
            _zoom(page,0)
            expect(page.locator('#arr-view-status')).to_have_text('Visible timeline: 0.000–0.100 s')
            page.locator('#arr-select-1').click()
            page.locator('#arr-trim-from-1').fill('7999');page.locator('#arr-trim-apply-1').click()
            page.locator('#arr-start-1').fill('479999');page.locator('#arr-start-1').press('Tab')
            _zoom(page,1)
            expect(page.locator('#arr-view-status')).to_have_text('Visible timeline: 59.900–60.000 s')
            page.locator('#arr-remove-1').click()
            expect(page.locator('#arr-view')).to_have_value('fit')
            expect(page.locator('#arr-zoom-selection')).to_be_disabled()
            assert not errors,errors
        finally:
            context.close()
    print('Arranger Zoom to selection: delayed-recovery import readiness, 80 native zooms, focus/selection retained, '
          'byte/history invariance, far offsets and one-frame endpoints at1280/320px passed',flush=True)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser',choices=['chromium','firefox','webkit']);parser.add_argument('--origin')
    args=parser.parse_args();server,origin=None,args.origin
    if not origin:
        server=subprocess.Popen(['node','scripts/serve.mjs'],cwd=ROOT,env={**os.environ,'PORT':'0'},stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
        origin=re.search(r'https?://[^\s/]+:\d+',server.stdout.readline()).group(0)
    try:
        with sync_playwright() as playwright:
            browser=launch_browser(playwright,args.browser)
            try:check_arranger_zoom(browser,origin)
            finally:browser.close()
    finally:
        if server:server.terminate();server.wait()
