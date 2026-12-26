"""Focused editor backup and recorder terminal-order browser regressions.

Uses native IndexedDB and, for capture, a real AudioWorklet and synthetic
MediaStream. It does not claim physical microphone or speaker qualification.
"""
import argparse
import io
import struct
import wave
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


def check_recovery_regressions(browser, origin):
    check_editor_backup_names(browser, origin)
    check_recorder_terminal_order(browser, origin)


def editor_snapshot(page):
    return page.evaluate("""async () => {
      const {EditorRecoveryStore}=await import('/src/core/editor-recovery.js');
      const store=new EditorRecoveryStore();
      try {
        const result=await store.read();
        return {token:result.token,name:result.project.name,state:result.project.editor.snapshot(),
          original:[...new Uint8Array(result.project.editor.originalBytes())]};
      } finally {await store.close();}
    }""")


def editor_backup(page):
    with page.expect_download() as result:
        page.locator('#editor-save-project').click()
    return Path(result.value.path()).read_bytes()


def check_editor_backup_names(browser, origin):
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(8000)
        audio.writeframes(struct.pack('<hhhh', -8192, 0, 8192, 16384) * 20)
    fixture = out.getvalue()
    context = browser.new_context(accept_downloads=True)
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.on('dialog', lambda dialog: dialog.accept())
        page.goto(origin + '/audio-editor/', wait_until='domcontentloaded')
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery ready.')
        page.locator('#editor-file').set_input_files({'name':'Source.wav','mimeType':'audio/wav','buffer':fixture})
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        page.locator('#editor-end').fill('40')
        page.locator('#editor-trim').click()
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        page.locator('#editor-undo').click()
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        before, backup = editor_snapshot(page), editor_backup(page)
        assert backup.endswith(fixture)
        for name in ['line\nbreak.wav','delete\x7f.wav','', 'a' * 513, '😀' * 257]:
            delivered = page.evaluate("""({name,bytes}) => {
              const file=new File([new Uint8Array(bytes)],name,{type:'audio/wav'});
              window.nameFixtureReads=0;
              Object.defineProperty(file,'arrayBuffer',{value:async()=>{
                window.nameFixtureReads++; return new Uint8Array(bytes).buffer;
              }});
              const input=document.querySelector('#editor-file');
              Object.defineProperty(input,'files',{configurable:true,value:[file]});
              input.dispatchEvent(new Event('change',{bubbles:true}));
              return file.name;
            }""", {'name':name,'bytes':list(fixture)})
            assert delivered == name, 'fixture must deliver the intended name'
            expect(page.locator('#editor-feedback')).to_contain_text('Unsupported WAV name.')
            assert page.evaluate('window.nameFixtureReads') == 0
            assert editor_snapshot(page) == before
            assert editor_backup(page) == backup, 'rejected names preserve full editable history and original bytes'
            expect(page.locator('#editor-redo')).to_be_enabled()
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery restored.')
        assert editor_snapshot(page) == before
        assert editor_backup(page) == backup
        page.locator('#editor-redo').click()
        expect(page.locator('#editor-info')).to_contain_text('40 frames')
        expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
        assert editor_snapshot(page)['token'] != before['token']
        # Test both code-unit and astral boundaries. These are synthetic File
        # names, independent of operating-system filename length limits.
        for name in ['a' * 512, '😀' * 256]:
            page.evaluate("""({name,bytes}) => {
              const file=new File([new Uint8Array(bytes)],name,{type:'audio/wav'});
              const input=document.querySelector('#editor-file');
              Object.defineProperty(input,'files',{configurable:true,value:[file]});
              input.dispatchEvent(new Event('change',{bubbles:true}));
            }""", {'name':name,'bytes':list(fixture)})
            expect(page.locator('#editor-feedback')).to_have_text('WAV loaded. Original audio is unchanged.')
            expect(page.locator('#editor-recovery-state')).to_have_text('Local editor recovery saved.')
            snapshot = editor_snapshot(page)
            assert snapshot['name'] == name
            assert bytes(snapshot['original']) == fixture
            assert editor_backup(page).endswith(fixture)
        assert not errors, errors
        print('Editor: invalid names rejected before read; exact backup/history/token retained; reload, redo, subsequent checkpoint and UTF-16 boundaries passed', flush=True)
    finally:
        context.close()


def check_recorder_terminal_order(browser, origin):
    context = browser.new_context(accept_downloads=True)
    try:
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.add_init_script("""(() => {
          // Keep the actual processor and native AudioWorkletNode. Only hold
          // delivery of its messages and shorten its documented capture limit.
          const NativeNode=globalThis.AudioWorkletNode;
          globalThis.AudioWorkletNode=class extends NativeNode {
            constructor(context,name,options) {
              super(context,name,{...options,processorOptions:{...options.processorOptions,maxFrames:128}});
              window.terminalFixture={messages:[],handler:null,node:this};
              const fixture=window.terminalFixture;
              Object.defineProperty(this.port,'onmessage',{configurable:true,
                set(value){fixture.handler=value;},get(){return fixture.handler;}});
              this.port.addEventListener('message',event=>fixture.messages.push(event.data));
              this.port.start();
            }
          };
          // On the prototype: WebKit may collect the navigator.mediaDevices object, and what was set on it is gone with it.
          Object.defineProperty(MediaDevices.prototype,'getUserMedia',{configurable:true,value:async()=>{
            const context=new AudioContext();window.fixtureInputContext=context;
            const oscillator=context.createOscillator(), gain=context.createGain(), destination=context.createMediaStreamDestination();
            gain.gain.value=.2;oscillator.frequency.value=440;
            oscillator.connect(gain).connect(destination);oscillator.start();await context.resume();
            window.fixtureInputTracks=destination.stream.getTracks();
            return destination.stream;
          }});
        })()""")
        page.goto(origin + '/recorder/', wait_until='domcontentloaded')
        expect(page.locator('#rec-start')).to_be_enabled()
        page.locator('#rec-start').click()
        page.wait_for_function('window.terminalFixture?.messages.some(message=>message.type==="end")', timeout=15000)
        assert page.evaluate('window.terminalFixture.messages.at(-1).reason') == 'limit'
        expected = page.evaluate("""() => {
          const chunks=window.terminalFixture.messages.filter(message=>message.type==='pcm');
          return chunks[0].channels.map(channel=>[...channel].map(value=>{
            const v=Math.max(-1,Math.min(1,value));return Math.trunc(v*(v<0?32768:32767));
          }));
        }""")
        assert expected and len(expected[0]) == 128
        page.locator('#rec-stop').click()
        expect(page.locator('#rec-state')).to_have_text('Finalizing recording…')
        page.evaluate("""() => {
          const fixture=window.terminalFixture;
          // release() clears port.onmessage during terminal handling. Keep the
          // same production callback to model already-queued duplicate delivery.
          fixture.deliver=fixture.handler;
          for(const data of fixture.messages)fixture.deliver({data});
        }""")
        expect(page.locator('#rec-state')).to_have_text('Recording reached the 60 second limit.')
        expect(page.locator('#rec-recovery')).to_contain_text('Local recovery saved.', timeout=15000)
        assert page.evaluate('window.fixtureInputTracks.every(track=>track.readyState==="ended")')
        with page.expect_download() as result:
            page.locator('#rec-save').click()
        original = Path(result.value.path()).read_bytes()
        with wave.open(str(result.value.path()),'rb') as audio:
            channels, frames = audio.getnchannels(), audio.getnframes()
            assert frames == 128 and channels == len(expected)
            pcm = struct.unpack('<' + 'h' * frames * channels, audio.readframes(frames))
            for channel in range(channels):
                assert list(pcm[channel::channels]) == expected[channel], 'saved WAV preserves actual native captured PCM'
        before = page.evaluate("""async () => {
          const {RecorderRecoveryStore}=await import('/src/core/recorder-recovery.js');
          const store=new RecorderRecoveryStore();try{return (await store.read()).token;}finally{await store.close();}
        }""")
        page.evaluate("""() => {
          const fixture=window.terminalFixture;
          if(fixture.handler!==null)throw new Error('Recorder did not clear its message handler on release');
          for(const data of fixture.messages)fixture.deliver({data});
        }""")
        after = page.evaluate("""async () => {
          const {RecorderRecoveryStore}=await import('/src/core/recorder-recovery.js');
          const store=new RecorderRecoveryStore();try{return (await store.read()).token;}finally{await store.close();}
        }""")
        assert before == after, 'duplicate terminal messages must not persist again'
        page.evaluate('window.fixtureInputContext.close()')
        page.on('dialog', lambda dialog: dialog.accept())
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('#rec-recovery')).to_contain_text('Recovered last locally saved take.')
        with page.expect_download() as result:
            page.locator('#rec-save').click()
        assert Path(result.value.path()).read_bytes() == original
        assert not errors, errors
        print('Recorder: native synthetic capture limit queued before Stop, truthful terminal status, exact PCM/WAV recovery and duplicate suppression passed', flush=True)
    finally:
        context.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('browser', choices=['chromium','firefox','webkit'])
    parser.add_argument('--origin', required=True)
    parser.add_argument('--executable')
    args = parser.parse_args()
    with sync_playwright() as playwright:
        options = {'executable_path':args.executable} if args.executable else {}
        browser = getattr(playwright,args.browser).launch(**options)
        try:
            check_recovery_regressions(browser,args.origin)
        finally:
            browser.close()
