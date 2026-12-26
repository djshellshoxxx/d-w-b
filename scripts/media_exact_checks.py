"""Native exact attached controls: bounded view and actual Bridge/peer checks.

A bounded view fixture supplies state and a delayed command acknowledgement.
The separate Bridge helper tests actual connected controls and portable original
WAV byte identity. Neither helper certifies live playback or physical audio.
"""
from playwright.sync_api import expect

FIXTURE = '''<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/src/media-controls.css">
<style>body{margin:0;padding:12px;background:#171d20;color:#fff}*{box-sizing:border-box}label{display:flex;flex-direction:column}input{font:inherit}button{font:inherit}#media-controls{max-width:100%;margin:0}#elsewhere{min-height:44px}</style>
</head><body><section id="media-controls" class="media-controls panel"></section><button id="elsewhere">Other action</button>
<script type="module">
import {MediaControlsView} from '/src/media-controls.js';
const state={attached:true,editable:true,revision:4,authority:{owner:1},epoch:'one',media:{name:'Original media',masterGain:.8,
tracks:[{id:'a',name:'First stem',gain:.75,pan:-.4,mute:false,solo:false}]}};
const calls=[];
let delay=40,reject=false,replaceBeforeAck=false;
const view=new MediaControlsView(document.querySelector('#media-controls'),{read:()=>state,dispatch:async command=>{
  const authority=state.authority,epoch=state.epoch;
  calls.push(structuredClone(command));await new Promise(resolve=>setTimeout(resolve,delay));
  if(reject||command.expectedRevision!==state.revision||authority!==state.authority||epoch!==state.epoch)throw new Error('State changed; retry.');
  if(command.id)Object.assign(state.media.tracks.find(track=>track.id===command.id),command.values);
  else state.media.masterGain=command.values.gain;
  state.revision++;
  if(replaceBeforeAck){replaceBeforeAck=false;state.media={...state.media,name:'Replacement',tracks:state.media.tracks.map(track=>({...track,gain:.2}))};state.revision++;}
  view.render();
}});
window.__mediaExact={state,calls,view,setDelay:value=>delay=value,setReject:value=>reject=value,setReplaceBeforeAck:value=>replaceBeforeAck=value,
transition(kind){if(kind==='revision')state.revision++;if(kind==='authority')state.authority={owner:2};if(kind==='epoch')state.epoch='two';if(kind==='lost')state.editable=false;view.render();}};
</script></body></html>'''


def check_media_exact(browser, origin):
    context = browser.new_context(viewport={'width':1280,'height':900})
    try:
        page, errors = context.new_page(), []
        page.on('pageerror',lambda error:errors.append(str(error)))
        page.route('**/__media_exact_fixture',lambda route:route.fulfill(status=200,content_type='text/html',body=FIXTURE))
        page.goto(origin + '/__media_exact_fixture')
        page.wait_for_function('window.__mediaExact !== undefined')
        gain, pan, master = (page.locator('#'+id) for id in ['media-track-0-gain-exact','media-track-0-pan-exact','media-master-gain-exact'])
        root=page.locator('#media-controls')

        def enter(control,value):
            control.click()
            control.fill(value)
            control.press('Enter')
            expect(root).to_have_attribute('aria-busy','false')

        enter(gain,'53')
        expect(gain).to_have_value('53')
        expect(gain).to_be_focused()
        expect(page.locator('#media-track-0-gain')).to_have_value('0.53')
        assert page.evaluate('window.__mediaExact.calls[0]') == {'type':'media.track.set','expectedRevision':4,'id':'a','values':{'gain':.53}}
        pan.click();pan.fill('-32');pan.press('Tab')
        expect(root).to_have_attribute('aria-busy','false')
        expect(pan).to_have_value('-32')
        enter(master,'64')
        expect(master).to_have_value('64')
        assert page.evaluate('window.__mediaExact.calls.length') == 3
        # No-op, fractional, empty and out-of-range edits do not enqueue commands.
        enter(gain,'53')
        for control,value in [(gain,'1.5'),(gain,''),(gain,'101'),(pan,'-101'),(master,'-1')]:
            enter(control,value)
            expect(page.locator('#media-controls-status')).to_contain_text('whole percent')
        assert page.evaluate('window.__mediaExact.calls.length') == 3
        gain.click();gain.fill('20');gain.press('Escape');gain.press('Tab')
        assert page.evaluate('window.__mediaExact.calls.length') == 3
        expect(gain).to_have_value('53')
        # Pointer reset cancels the number draft before native change-on-blur.
        gain.click();gain.fill('20');page.locator('#media-track-0-gain-reset').click()
        expect(root).to_have_attribute('aria-busy','false')
        expect(gain).to_have_value('100')
        assert page.evaluate('window.__mediaExact.calls.length') == 4
        assert page.evaluate('window.__mediaExact.calls.at(-1).values') == {'gain':1}
        page.locator('#media-track-0-pan-reset').click();expect(root).to_have_attribute('aria-busy','false');expect(pan).to_have_value('0')
        page.locator('#media-master-gain-reset').click();expect(root).to_have_attribute('aria-busy','false');expect(master).to_have_value('100')
        # A user who leaves during the acknowledgement keeps their new focus.
        page.evaluate('window.__mediaExact.setDelay(200)')
        gain.click();gain.fill('53');gain.press('Enter')
        expect(gain).to_be_disabled()
        page.locator('#elsewhere').click()
        expect(root).to_have_attribute('aria-busy','false')
        expect(page.locator('#elsewhere')).to_be_focused()
        # A successful old gesture must not edit a replacement that arrived
        # while its acknowledgement was pending, even with identical authority.
        page.evaluate('window.__mediaExact.setReplaceBeforeAck(true)')
        gain.click();gain.fill('40');gain.press('Enter')
        expect(root).to_have_attribute('aria-busy','false')
        expect(gain).to_be_focused()
        expect(gain).to_have_value('20')
        settled_count=page.evaluate('window.__mediaExact.calls.length')
        gain.evaluate('''input=>{
            input.dispatchEvent(new KeyboardEvent('keydown',{key:'0',repeat:true,bubbles:true,cancelable:true}));
            input.value='40';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
        }''')
        assert page.evaluate('window.__mediaExact.calls.length') == settled_count,'A successful gesture tail must not edit replacement media'
        expect(gain).to_have_value('20')
        # A fresh nonrepeated key after Enter still starts the next draft,
        # without requiring a pointer click or another focus transition.
        gain.press('Control+a');gain.press('5');gain.press('3');gain.press('Enter')
        expect(root).to_have_attribute('aria-busy','false')
        expect(gain).to_have_value('53')
        # Automatic focus restoration after a rejection is not a fresh gesture.
        page.evaluate('window.__mediaExact.setReject(true)')
        gain.click();gain.fill('40');gain.press('Enter')
        expect(root).to_have_attribute('aria-busy','false')
        expect(gain).to_be_focused()
        rejected_count=page.evaluate('window.__mediaExact.calls.length')
        gain.evaluate('''input=>{
            input.dispatchEvent(new KeyboardEvent('keydown',{key:'0',repeat:true,bubbles:true,cancelable:true}));
            input.value='40';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
        }''')
        assert page.evaluate('window.__mediaExact.calls.length') == rejected_count,'Restored focus must not rebase a rejected repeat tail'
        page.evaluate('window.__mediaExact.setReject(false)')
        # A new revision cancels the unfinished numeric field and repeat tail.
        gain.click();gain.fill('40')
        count=page.evaluate('window.__mediaExact.calls.length')
        page.evaluate('window.__mediaExact.transition("revision")')
        gain.evaluate('''input=>{
            input.dispatchEvent(new KeyboardEvent('keydown',{key:'0',repeat:true,bubbles:true,cancelable:true}));
            input.value='40';input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));
        }''')
        assert page.evaluate('window.__mediaExact.calls.length') == count
        expect(gain).to_have_value('53')
        # Layout: real rendered view, widths and both exact/reset hit targets.
        for width in [1280,768,390,320]:
            page.set_viewport_size({'width':width,'height':900})
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'),width
            for selector in ['#media-track-0-gain-exact','#media-track-0-pan-exact','#media-master-gain-exact','#media-track-0-gain-reset']:
                box=page.locator(selector).bounding_box()
                assert box and box['height']>=44 and box['width']>=44,(width,selector,box)
        assert not errors,errors
        print('Native attached exact controls VIEW FIXTURE: typed gain/signed-pan/submix, no-op/invalid/Escape/reset, focus pending/abandon, stale-repeat refusal and 4 widths passed; Bridge/audio/WAV bytes not exercised',flush=True)
    finally:
        context.close()


def check_media_exact_bridge(browser, origin):
    """Actual Bridge/peer controls and portable source bytes, without live playback."""
    import json
    import struct
    from rack_smoke_helpers import open_rack, open_studio, studio_history
    context=browser.new_context(accept_downloads=True)
    try:
        page=context.new_page()
        errors=[]
        context.on('page',lambda opened:opened.on('pageerror',lambda error:errors.append(str(error))))
        page.on('pageerror',lambda error:errors.append(str(error)))
        open_rack(page,origin,session='media-exact-bridge')
        page.evaluate('window.__dawRack.ready')
        open_studio(page)
        fixture=page.evaluate('''async()=>{
            const {createProject}=await import('/src/core/project.js');
            const {encodeWav}=await import('/src/core/synthesis.js');
            const {encodeMediaMix}=await import('/src/core/media-mix.js');
            const {encodeBridgeBundle}=await import('/src/core/bridge-bundle.js');
            const project=createProject();project.name='Exact stem source';project.notes=[];project.drums=[];project.settings.autosave=false;
            const pcm=new Float32Array(800).fill(.125);
            const bytes=await encodeWav({numberOfChannels:1,sampleRate:8000,length:pcm.length,getChannelData:()=>pcm}).arrayBuffer();
            const media=encodeMediaMix({name:'Exact stem mix',masterGain:.8,tracks:[{id:'source',name:'Original stem',gain:.75,pan:-.4,mute:false,solo:false,bytes}]});
            return {bundle:Array.from(new Uint8Array(encodeBridgeBundle(project,media))),source:Array.from(new Uint8Array(bytes))};
        }''')
        # Preserve the production migration gate rather than injecting media
        # into a legacy project-only recovery store.
        page.locator('#checkpoint').click()
        expect(page.locator('#checkpoint')).to_be_enabled(timeout=15000)
        expect(page.locator('#save-status')).to_contain_text('Saved ',timeout=15000)
        page.once('dialog',lambda dialog:dialog.accept())
        page.locator('#migrate-recovery').click()
        expect(page.locator('#migrate-recovery')).to_be_hidden(timeout=15000)
        expect(page.locator('#open-bundle')).to_be_enabled(timeout=15000)
        page.locator('#bundle-file').set_input_files({'name':'Source.daewaeb-bridge','mimeType':'application/octet-stream','buffer':bytes(fixture['bundle'])})
        try:
            expect(page.locator('#media-track-0-gain-exact')).to_have_value('75',timeout=15000)
        except Exception:
            print('Bridge exact-control setup state:',page.evaluate('window.__dawRack.tray'),flush=True)
            raise
        peer=context.new_page()
        peer.goto(origin+'/mixer/?session=media-exact-bridge')
        expect(peer.locator('#connection-state')).to_have_text('Standalone',timeout=15000)
        peer.locator('#connect').click()
        expect(peer.locator('#connection-state')).to_have_text('Bridge connected',timeout=15000)
        expect(peer.locator('#media-track-0-gain-exact')).to_be_enabled(timeout=15000)
        for id,value in [('media-track-0-gain-exact','53'),('media-track-0-pan-exact','-32'),('media-master-gain-exact','64')]:
            control=peer.locator('#'+id);control.click();control.fill(value);control.press('Enter')
            expect(peer.locator('#media-controls')).to_have_attribute('aria-busy','false',timeout=15000)
            expect(page.locator('#'+id)).to_have_value(value,timeout=15000)

        def portable():
            with page.expect_download() as saved:page.locator('#save-bundle').click()
            data=saved.value.path().read_bytes()
            project_len,media_len=struct.unpack_from('<II',data,8)
            assert data[:8]==b'DWBRG001' and len(data)==16+project_len+media_len
            media=data[16+project_len:]
            assert media[:8]==b'DWMIX001'
            meta_len,=struct.unpack_from('<I',media,8)
            manifest=json.loads(media[12:12+meta_len])
            assert len(manifest['tracks'])==1
            assert media[12+meta_len:]==bytes(fixture['source']),'Every original WAV byte must survive exact controls'
            return data,manifest

        changed,manifest=portable()
        assert manifest['tracks'][0]['gain']==.53 and manifest['tracks'][0]['pan']==-.32 and manifest['masterGain']==.64,manifest
        for id,value in [('media-master-gain-exact','80'),('media-track-0-pan-exact','-40'),('media-track-0-gain-exact','75')]:
            studio_history(page,'undo');expect(peer.locator('#'+id)).to_have_value(value,timeout=15000)
        restored,_=portable()
        assert restored==bytes(fixture['bundle']),'Three exact edits must undo to the identical portable bundle'
        for _ in range(3):studio_history(page,'redo')
        expect(peer.locator('#media-track-0-gain-exact')).to_have_value('53',timeout=15000)
        assert portable()[0]==changed
        assert not errors,errors
        print('Native attached exact controls BRIDGE: actual connected Mixer gain/pan/submix commands, three-step Undo/Redo, portable roundtrip and original WAV byte identity passed; live playback/physical audio UNRUN',flush=True)
    finally:
        context.close()
