"""Native shared-engine media-loop PCM and interruption qualification."""
from playwright.sync_api import expect


def check_media_loop_engine(browser, origin):
    context = browser.new_context()
    try:
        page = context.new_page()
        page.goto(origin + '/instruments/', wait_until='domcontentloaded')
        expect(page.locator('#instrument-cutoff')).to_be_visible()
        result = page.evaluate("""async () => {
            const {AudioEngine} = await import('/src/core/engine.js');
            const {createProject} = await import('/src/core/project.js');
            const {createGraph, encodeWav} = await import('/src/core/synthesis.js');
            const {encodeMediaMix} = await import('/src/core/media-mix.js');
            const rate = 8000;
            const cases = [
                {name:'short padded', frames:400, bpm:120, start:0, end:1, seek:0},
                {name:'exact length', frames:4000, bpm:120, start:0, end:1, seek:0.5},
                {name:'long subregion', frames:12000, bpm:120, start:1, end:2, seek:1.5},
                {name:'fractional boundaries', frames:4000, bpm:137, start:0.25, end:1.75, seek:0.75},
            ];
            let checked = 0, maximumError = 0;
            for (const fixture of cases) {
                const samples = Float32Array.from({length:fixture.frames}, (_,i) =>
                    Math.floor(i / 128) % 2 ? -0.25 : 0.375);
                const wav = await encodeWav({numberOfChannels:1, sampleRate:rate,
                    length:samples.length, getChannelData:()=>samples}).arrayBuffer();
                const media = encodeMediaMix({name:fixture.name, masterGain:1, tracks:[
                    {id:'source', name:'source.wav', gain:1, pan:0, mute:false, solo:false, bytes:wav},
                ]});
                const project = createProject();
                project.notes=[]; project.drums=[]; project.master.gain=1;
                Object.assign(project.transport, {bpm:fixture.bpm, loop:true,
                    loopStart:fixture.start, loopEnd:fixture.end, metronome:false});
                const start = fixture.start * 60 / fixture.bpm;
                const end = fixture.end * 60 / fixture.bpm;
                const offset = fixture.seek * 60 / fixture.bpm;
                const duration = end - start;
                const offline = new OfflineAudioContext(2, Math.ceil(duration * rate * 4) + 128, rate);
                const engine = new AudioEngine();
                // Exercise the production scheduling/buffer path with native
                // offline nodes. Its unrelated realtime polling timer is idle.
                engine._startTimer = () => {};
                engine.context = offline;
                engine.graph = createGraph(offline, project);
                engine.setProject(project, media);
                engine._anchorBeat = fixture.seek; engine._anchorTime = 0;
                try {
                    engine._scheduleMedia();
                    if (engine._voices.size !== 1 || engine._media.length !== fixture.frames)
                        throw new Error(fixture.name + ': media voice or original length changed');
                    const expectedLength = Math.max(fixture.frames, Math.ceil(end * rate));
                    if (engine._mediaBuffer.length !== expectedLength)
                        throw new Error(fixture.name + ': wrong playback padding');
                    const rendered = await offline.startRendering();
                    for (let frame = 0; frame < rendered.length; frame++) {
                        const time = offset + frame / rate;
                        const position = start + ((time - start) % duration + duration) % duration;
                        const sourceFrame = position * rate;
                        // Native interpolation at discontinuities can differ
                        // between engines. Compare the interiors of constant
                        // PCM blocks and silence, retaining their exact phase.
                        const edge = sourceFrame % 128;
                        if (edge < 4 || edge > 124 || Math.abs(sourceFrame - fixture.frames) < 4 ||
                            (position - start) * rate < 4 || (end - position) * rate < 4) continue;
                        for (const channel of [0, 1]) {
                            const expected = engine._media.getChannelData(channel)[Math.floor(sourceFrame)] ?? 0;
                            const actual = rendered.getChannelData(channel)[frame];
                            const error = Math.abs(actual - expected);
                            maximumError = Math.max(maximumError, error);
                            if (error > 0.00002) throw new Error(
                                fixture.name + ': PCM phase/sample mismatch at frame ' + frame +
                                ', channel ' + channel + ', expected ' + expected + ', actual ' + actual);
                            checked++;
                        }
                    }
                } finally {
                    engine.stop();
                }
            }
            return {cases:cases.length, checked, maximumError};
        }""")
        assert result['cases'] == 4 and result['checked'] > 60000, result
        assert result['maximumError'] <= 0.00002, result
        print('Media loop native PCM: short/equal/long audio, silence padding, seek and fractional boundaries: passed', flush=True)

        page.evaluate("""async () => {
            const {AudioEngine} = await import('/src/core/engine.js');
            const {createProject} = await import('/src/core/project.js');
            const {encodeMediaMix} = await import('/src/core/media-mix.js');
            const {encodeWav} = await import('/src/core/synthesis.js');
            const samples = new Float32Array(8000).fill(0.25);
            const wav = await encodeWav({numberOfChannels:1,sampleRate:8000,
                length:samples.length,getChannelData:()=>samples}).arrayBuffer();
            const bytes = encodeMediaMix({name:'Loop lifetime',masterGain:1,tracks:[
                {id:'a',name:'a.wav',gain:1,pan:-1,mute:false,solo:false,bytes:wav},
            ]});
            const project = createProject();
            project.notes=[]; project.drums=[]; project.master.gain=0.5;
            Object.assign(project.transport,{bpm:240,loop:true,loopStart:1,loopEnd:3,metronome:false});
            const engine = window.loopEngine = new AudioEngine();
            engine.setProject(project,bytes);
            const addButton = (id, text, action) => {
                const button=document.createElement('button');
                button.id=id; button.textContent=text;
                button.onclick=()=>action().catch(error=>window.loopError=error.message);
                document.body.prepend(button);
            };
            addButton('loop-engine-start','Start looping media',()=>engine.start());
            addButton('loop-device-resume','Resume audio device',()=>engine.context.resume());
        }""")
        page.locator('#loop-engine-start').click()
        page.wait_for_function("""() => {
            const e=window.loopEngine;
            return window.loopError || (e.playing && e.context.currentTime-e._anchorTime > 1.6 &&
                e._voices.size===1 && e.getStats().peak>0.05);
        }""", timeout=10000)
        assert page.evaluate('() => !window.loopError'), page.evaluate('() => window.loopError')
        assert page.evaluate("""() => {
            const e=window.loopEngine;
            const absolute=e._anchorBeat+(e.context.currentTime-e._anchorTime)*4;
            const expected=1+((absolute-1)%2+2)%2;
            const phaseError=Math.abs(e.getStats().beat-expected);
            if (Math.min(phaseError,2-phaseError)>0.05) return false;
            e.seek(2);
            if (Math.abs(e.getStats().beat-2)>0.01 || e._voices.size!==1) return false;
            e.panic();
            window.loopStoppedAt=e.context.currentTime;
            return !e.playing && e._voices.size===0;
        }"""), 'looping media must retain one cancellable source and its musical phase'
        page.wait_for_function("""() => {
            const e=window.loopEngine;
            return e.context.currentTime > window.loopStoppedAt+0.15 && e.getStats().peak<0.00001;
        }""", timeout=10000)
        page.locator('#loop-engine-start').click()
        page.wait_for_function('window.loopEngine.playing && window.loopEngine.getStats().peak>0.05', timeout=10000)
        page.evaluate('window.loopEngine.context.suspend()')
        page.wait_for_function("""() => {
            const e=window.loopEngine;
            return e.context.state==='suspended' && !e.playing && e._voices.size===0;
        }""", timeout=10000)
        page.evaluate('window.loopInterruptedAt=window.loopEngine.context.currentTime')
        page.locator('#loop-device-resume').click()
        page.wait_for_function("""() => {
            const e=window.loopEngine;
            return window.loopError || (e.context.state==='running' &&
                e.context.currentTime>window.loopInterruptedAt+0.15);
        }""", timeout=10000)
        assert page.evaluate("""() => {
            const e=window.loopEngine;
            return !window.loopError && !e.playing && e._voices.size===0 && e.getStats().peak<0.00001;
        }"""), 'resuming the audio device must not resume a canceled loop'
        page.locator('#loop-engine-start').click()
        page.wait_for_function('window.loopEngine.playing && window.loopEngine.getStats().peak>0.05', timeout=10000)
        assert page.evaluate("""async () => {
            const e=window.loopEngine;
            await e.close();
            return e.getStats().state==='closed' && !e.playing && e._voices.size===0 && !e.hasMedia;
        }""")
        print('Media loop native lifecycle: repeated phase, single voice, seek, panic silence, interruption and explicit restart: passed', flush=True)
    finally:
        context.close()
