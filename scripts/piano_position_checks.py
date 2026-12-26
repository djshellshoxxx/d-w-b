"""Piano ruler, note and menu positions use the project's own bar/beat/tick meter.

Checks labels and focus without playing audio or adding notes. Frame-only
Arranger timing deliberately remains unchanged.
"""
import argparse
import os
from pathlib import Path
import re
import subprocess

from playwright.sync_api import expect,sync_playwright
from smoke_launch import launch_browser

ROOT=Path(__file__).resolve().parents[1]


def _load_meter(page,per):
    data=page.evaluate('''async per=>{
      const {createProject}=await import('/src/core/project.js');const project=createProject();
      project.notes=[];project.drums=[];project.transport.beatsPerBar=per;
      project.settings.autosave=false;return JSON.stringify(project);
    }''',per)
    page.locator('#project-file').set_input_files({'name':'meter.daewaeb','mimeType':'application/json','buffer':data.encode()})
    expect(page.locator('#pattern-meter')).to_contain_text('meter '+str(per)+'/4')


def check_piano_positions(browser,origin):
    for width in [1280,320]:
        context=browser.new_context(viewport={'width':width,'height':900})
        try:
            page,errors=context.new_page(),[]
            page.on('pageerror',lambda error:errors.append(str(error)))
            page.on('dialog',lambda dialog:dialog.accept())
            page.goto(origin+'/piano-roll/',wait_until='domcontentloaded')
            expect(page.locator('#connection-state')).to_have_text('Standalone',timeout=15000)
            cell=page.locator('.note-cell[data-pitch="60"][data-step="16"]')
            for per in [3,4,7]:
                cell.focus()
                page.evaluate('() => { window.positionCell=document.activeElement; }')
                _load_meter(page,per)
                assert page.evaluate('document.activeElement===positionCell && positionCell.isConnected'),'meter refresh replaced the focused grid cell'
                result=page.evaluate('''async per=>{
                  const {formatPosition}=await import('/src/core/project.js');const grid=document.getElementById('piano-grid');
                  const cells=[...grid.querySelectorAll('.note-cell')],ruler=[...grid.querySelectorAll('.piano-ruler [data-ruler-step]')];
                  return {controls:grid.querySelectorAll('button').length,tabStops:grid.querySelectorAll('[tabindex="0"]').length,
                    notes:cells.length,bad:cells.filter(el=>!el.getAttribute('aria-label').includes('position '+formatPosition(Number(el.dataset.step)/4,per))).length,
                    ruler:ruler.map(el=>({step:Number(el.dataset.rulerStep),text:el.textContent,title:el.title,expected:formatPosition(Number(el.dataset.rulerStep)/4,per)}))};
                }''',per)
                assert result['controls']==825 and result['notes']==800 and result['tabStops']==1,result
                assert result['bad']==0 and len(result['ruler'])==8,result
                for label in result['ruler']:
                    assert label['title']==label['expected'],label
                    bar,beat,_=label['expected'].split('.')
                    assert label['text']==str(int(bar))+'.'+beat,label
                revision=page.locator('#revision').inner_text()
                page.locator('#piano-zoom-fit').click()
                assert page.evaluate('''() => [...document.querySelectorAll('.piano-ruler span')].every(el=>el.scrollWidth<=el.clientWidth+1)'''),'ruler label clipped in Fit'
                page.locator('#piano-zoom-in').click()
                assert page.evaluate('''() => [...document.querySelectorAll('.piano-ruler span')].every(el=>el.scrollWidth<=el.clientWidth+1)'''),'ruler label clipped after zoom'
                cell.click(button='right')
                expected=page.evaluate('async per=>(await import("/src/core/project.js")).formatPosition(4,per)',per)
                expect(page.locator('.piano-menu-title')).to_have_text('C4 · '+expected)
                page.keyboard.press('Escape')
                assert page.locator('#revision').inner_text()==revision,'label/focus/zoom interactions changed project history'
            # A meter refresh also updates an already-open context title in place.
            cell.click(button='right')
            page.evaluate('() => {window.positionMenuFocus=document.activeElement;}')
            _load_meter(page,3)
            expect(page.locator('.piano-menu-title')).to_have_text('C4 · 002.2.00')
            assert page.evaluate('document.activeElement===positionMenuFocus'),'label refresh changed menu focus'
            assert not errors,errors
        finally:
            context.close()
    print('Piano positions: 3/4,4/4,7/4 labels match transport, all825controls retained, '
          'meter/menu updates preserve focus, Fit labels readable at1280/320px and no label-only history writes passed',flush=True)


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
            try:check_piano_positions(browser,origin)
            finally:browser.close()
    finally:
        if server:server.terminate();server.wait()
