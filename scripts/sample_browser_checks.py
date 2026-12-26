"""Local sample browser: native keyboard/import/history; strict audible lifecycle.

Default requires a running native AudioContext. --layout-only explicitly skips
playback for local machines without audio output; it is not a playback pass.
"""
import argparse
import io
import os
from pathlib import Path
import re
import struct
import subprocess
import wave
from playwright.sync_api import expect,sync_playwright
from smoke_launch import launch_browser
ROOT=Path(__file__).resolve().parents[1]
PROBE='''(() => {
 const Native=window.AudioContext||window.webkitAudioContext;
 window.__sampleProbe={contexts:[],nodes:[],live:0,peak:0,starts:0};
 if(!Native)return;
 class ObservedContext extends Native {
  constructor(...args){super(...args);window.__sampleProbe.contexts.push(this);}
  close(...args){this.__closeStack=new Error().stack;return super.close(...args);}
  createBufferSource(...args){const node=super.createBufferSource(...args),probe=window.__sampleProbe;let live=false;
   const start=node.start.bind(node),stop=node.stop.bind(node),ended=()=>{if(live){live=false;probe.live--;}};
   node.start=(...args)=>{start(...args);live=true;probe.starts++;probe.peak=Math.max(probe.peak,++probe.live);};
   node.stop=(...args)=>{ended();return stop(...args);};node.addEventListener('ended',ended);probe.nodes.push(node);return node;
  }
 }
 window.AudioContext=ObservedContext;if(window.webkitAudioContext)window.webkitAudioContext=ObservedContext;
})();'''

def wav(value):
    data=io.BytesIO()
    with wave.open(data,'wb') as out:
        # Longer than a single check's bounded wait, so EOF cannot close the
        # shared context while a slow runner moves to the next selection.
        out.setnchannels(1);out.setsampwidth(2);out.setframerate(8000);out.writeframes(struct.pack('<h',value)*240000)
    return data.getvalue()


def check_sample_browser(browser,origin,playback=True):
    context=browser.new_context(accept_downloads=True,viewport={'width':1280,'height':900})
    context.add_init_script(PROBE)
    try:
        page=context.new_page();errors=[]
        page.on('pageerror',lambda error:errors.append(str(error)))
        page.goto(origin+'/arranger/')
        expect(page.locator('#arr-import')).to_be_enabled(timeout=15000)
        # Simulate the persisted lifecycle messages. This proves reload/reinit,
        # not that this particular browser chose to use its real BFCache.
        page.evaluate('window.__sampleRestoredMarker=true')
        with page.expect_navigation(wait_until='domcontentloaded'):
            page.evaluate('''()=>{
                window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
                window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
            }''')
        expect(page.locator('#arr-import')).to_be_enabled(timeout=15000)
        assert page.evaluate('window.__sampleRestoredMarker===undefined')
        files=[{'name':'First.wav','mimeType':'audio/wav','buffer':wav(1000)},
               {'name':'Second <literal>.wav','mimeType':'audio/wav','buffer':wav(2000)}]
        page.locator('#sample-files').set_input_files(files)
        expect(page.locator('#sample-list option')).to_have_count(2)
        assert page.locator('#sample-list img').count()==0
        expect(page.locator('#arr-lanes > .arr-lane')).to_have_count(0)
        expect(page.locator('#arr-state')).to_have_text('Stopped')
        listing=page.locator('#sample-list');listing.focus()
        for key,index in [('End','1'),('Home','0'),('ArrowDown','1')]:
            listing.press(key);expect(listing).to_have_value(index)
        if playback:
            page.locator('#sample-audition').click()
            expect(page.locator('#arr-state')).to_have_text('Playing',timeout=15000)
            # Return no function: Playwright evaluates a returned function by
            # calling it, which would end this preview during capture itself.
            page.evaluate('()=>{window.__sampleOldEnded=window.__sampleProbe.nodes.at(-1).onended;}')
            for n in range(10):
                starts=page.evaluate('window.__sampleProbe.starts')
                listing.focus();listing.press('ArrowUp' if n%2==0 else 'ArrowDown')
                page.wait_for_function('n=>window.__sampleProbe.starts>n',arg=starts,timeout=15000)
                expect(page.locator('#arr-state')).to_have_text('Playing')
            page.evaluate('window.__sampleOldEnded()')
            expect(page.locator('#arr-state')).to_have_text('Playing')
            stats=page.evaluate('({contexts:window.__sampleProbe.contexts.map(c=>({state:c.state,closedAt:c.__closeStack})),starts:window.__sampleProbe.starts,live:window.__sampleProbe.live,peak:window.__sampleProbe.peak,status:document.querySelector("#sample-status").textContent})')
            assert len(stats['contexts'])==1,stats
            assert page.evaluate('window.__sampleProbe.peak')==1
            assert page.evaluate('window.__sampleProbe.nodes.at(-1).buffer.getChannelData(0)[100]')==2000/32768
        page.locator('#sample-start').fill('120')
        page.locator('#sample-place').click()
        expect(page.locator('#arr-lanes > .arr-lane')).to_have_count(1,timeout=15000)
        expect(page.locator('#arr-start-0')).to_have_value('120')
        expect(page.locator('#sample-audition')).to_have_attribute('aria-pressed','false')
        expect(page.locator('#arr-state')).to_have_text('Stopped')
        assert page.evaluate('window.__sampleProbe.live')==0
        def save():
            with page.expect_download() as saved:page.locator('#arr-save').click()
            return saved.value.path().read_bytes()
        original=save()
        decoded=page.evaluate('''async data=>{
          const {decodeArrangement}=await import('/src/core/arrangement.js');const state=decodeArrangement(new Uint8Array(data).buffer);
          return {starts:state.starts,name:state.mix.tracks[0].name,bytes:Array.from(new Uint8Array(state.mix.tracks[0].bytes))};
        }''',list(original))
        assert decoded['starts']==[120] and decoded['name']==files[1]['name']
        assert bytes(decoded['bytes'])==files[1]['buffer']
        page.locator('#arr-undo').click();expect(page.locator('#arr-lanes > .arr-lane')).to_have_count(0)
        page.locator('#arr-redo').click();expect(page.locator('#arr-lanes > .arr-lane')).to_have_count(1)
        assert save()==original,'One placement must be one exact reversible edit'
        # Invalid placement preserves the project, original audio and history.
        page.locator('#sample-files').set_input_files({'name':'Bad.wav','mimeType':'audio/wav','buffer':bytes(44)})
        page.locator('#sample-place').click()
        expect(page.locator('#sample-status')).to_contain_text('Invalid RIFF',timeout=15000)
        assert save()==original
        for width in [1280,390,320]:
            page.set_viewport_size({'width':width,'height':900})
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'),width
        # Session-linked and embedded pages may browse/place, but cannot create
        # an independent audition source or claim an audio/session owner.
        for query in ['?embed=1','?session=sample-owner']:
            linked=context.new_page();linked.on('pageerror',lambda error:errors.append(str(error)))
            linked.goto(origin+'/arranger/'+query)
            expect(linked.locator('#arr-import')).to_be_enabled(timeout=15000)
            linked.locator('#sample-files').set_input_files(files[0])
            expect(linked.locator('#sample-audition')).to_be_disabled()
            expect(linked.locator('#sample-status')).to_contain_text('Audition unavailable')
            assert linked.evaluate('window.__sampleProbe.contexts.length')==0
            linked.close()
        host=context.new_page()
        host.route('**/__sample_framed_fixture',lambda route:route.fulfill(status=200,content_type='text/html',body='<iframe src="/arranger/"></iframe>'))
        host.goto(origin+'/__sample_framed_fixture')
        framed=host.frame_locator('iframe')
        expect(framed.locator('#arr-import')).to_be_enabled(timeout=15000)
        framed.locator('#sample-files').set_input_files(files[0])
        expect(framed.locator('#sample-audition')).to_be_disabled()
        assert host.frames[1].evaluate('window.__sampleProbe.contexts.length')==0
        host.close()
        assert not errors,errors
        print('Sample browser: native keyboard Home/End/arrows, explicit-frame placement, exact source WAV/portable UndoRedo, invalid import retention, 3 widths and linked/embedded audition refusal passed; '+('native 10 switches, one context/one live source and stale-end callback passed' if playback else 'native playback UNRUN (layout-only)'),flush=True)
    finally:context.close()

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('browser',choices=['chromium','firefox','webkit']);parser.add_argument('--layout-only',action='store_true');args=parser.parse_args()
    server=subprocess.Popen(['node','scripts/serve.mjs'],cwd=ROOT,env={**os.environ,'PORT':'0'},stdout=subprocess.PIPE,text=True)
    try:
        origin=re.search(r'https?://[^\s/]+:\d+',server.stdout.readline()).group(0)
        with sync_playwright() as p:
            browser=launch_browser(p,args.browser)
            try:check_sample_browser(browser,origin,playback=not args.layout_only)
            finally:browser.close()
    finally:server.terminate();server.wait()
