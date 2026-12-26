"""Real-clock PCM check: an accepted pre-Play mute applies before voices start."""

def check_engine_start_mix(browser, origin):
    page = browser.new_page()
    try:
        page.goto(origin + '/README.md')
        page.evaluate('''() => {
          document.body.innerHTML = '<button id="start-probe">Run audio check</button>';
          document.querySelector('button').onclick = () => {
            window.__startMixResult = (async () => {
              const {AudioEngine} = await import('/src/core/engine.js');
              const {createProject} = await import('/src/core/project.js');
              const c = new AudioContext(), engine = new AudioEngine();
              const rows = [];
              try {
                await c.resume();
                const code = `class StartMixProbe extends AudioWorkletProcessor {
                  process(inputs) {
                    let peak=0, finite=true;
                    for(const channel of inputs[0] || []) for(const sample of channel) {
                      finite = finite && Number.isFinite(sample);
                      peak = Math.max(peak, Math.abs(sample));
                    }
                    this.port.postMessage({frame:currentFrame,peak,finite});
                    return true;
                  }
                }; registerProcessor('start-mix-probe',StartMixProbe);`;
                const url=URL.createObjectURL(new Blob([code],{type:'text/javascript'}));
                try { await c.audioWorklet.addModule(url); }
                finally { URL.revokeObjectURL(url); }
                const probe = new AudioWorkletNode(c,'start-mix-probe');
                probe.port.onmessage = event => rows.push(event.data);
                probe.connect(c.destination); // Observer output is silent; keep it processing.
                const p=createProject(); p.transport.metronome=false;
                engine.setProject(p); engine.adoptContext(c);
                engine.graph.analyser.connect(probe);
                const waitClock = async target => {
                  const deadline=performance.now()+5000;
                  while(c.currentTime < target) {
                    if(c.state !== 'running' || performance.now() > deadline)
                      throw new Error('Audio clock stopped before observation completed');
                    await new Promise(r=>setTimeout(r,5));
                  }
                };
                const initial=c.currentTime;
                await waitClock(initial+.05);
                if(c.state !== 'running') throw new Error('Real audio clock is not running');
                const muted=structuredClone(p);
                for(const track of muted.tracks) track.mute=true;
                const boundary=Math.ceil(c.currentTime*c.sampleRate);
                // Deliberately no settling wait between accepted mute and Play.
                engine.setProject(muted); await engine.start();
                const started=c.currentTime;
                await waitClock(started+.3);
                const silent=rows.filter(r=>r.frame>=boundary);
                engine.stop();
                const positiveBoundary=Math.ceil(c.currentTime*c.sampleRate);
                engine.setProject(p); await engine.start();
                const positiveStart=c.currentTime;
                await waitClock(positiveStart+.3);
                const positive=rows.filter(r=>r.frame>=positiveBoundary);
                return {state:c.state, initial, end:c.currentTime,
                  silentBlocks:silent.length, positiveBlocks:positive.length,
                  silentPeak:Math.max(...silent.map(r=>r.peak)),
                  positivePeak:Math.max(...positive.map(r=>r.peak)),
                  finite:[...silent,...positive].every(r=>r.finite),
                  framesAdvance:silent.at(-1)?.frame>silent[0]?.frame && positive.at(-1)?.frame>positive[0]?.frame};
              } finally { await engine.close(); await c.close(); }
            })();
          };
        }''')
        page.locator('#start-probe').click()
        result = page.evaluate('window.__startMixResult')
        assert result['state'] == 'running' and result['end'] > result['initial'], result
        assert result['silentBlocks'] > 10 and result['positiveBlocks'] > 10, result
        assert result['finite'] and result['framesAdvance'], result
        assert result['silentPeak'] == 0, result
        assert result['positivePeak'] > .02, result
        print('Engine immediate pre-Play mute: real advancing PCM is zero; unmuted positive control passed', result, flush=True)
    finally:
        page.close()
