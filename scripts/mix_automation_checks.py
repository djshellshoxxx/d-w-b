"""Native PCM regression for pre-render mute, nonunity gain and signed pan."""

def check_mix_automation(browser, origin):
    page = browser.new_page()
    try:
        page.goto(origin + '/README.md')
        result = page.evaluate('''async () => {
          const {createGraph, updateMix} = await import('/src/core/synthesis.js');
          const {createProject} = await import('/src/core/project.js');
          const rows = [];
          for (const routed of [false, true]) {
            const c = new OfflineAudioContext(2, 4800, 48000), p = createProject();
            const g = createGraph(c, p, false, {routed});
            if (routed) {g.channels.get('drums').pan.connect(g.master);g.master.connect(c.destination);}
            const s = new ConstantSourceNode(c, {offset:1});
            s.connect(g.channels.get('drums').input);s.start();
            p.tracks[1].mute = true;
            for(let i=0;i<1000;i++)updateMix(c,g,p);
            const b = await c.startRendering();
            rows.push({routed, peak:Math.max(...b.getChannelData(0).map(Math.abs), ...b.getChannelData(1).map(Math.abs))});
          }
          const c = new OfflineAudioContext(2, 9600, 48000), p=createProject();
          p.master.gain=.43;p.tracks[0].gain=.6;p.tracks[0].pan=-.6;
          const g=createGraph(c,p), s=new ConstantSourceNode(c,{offset:1});
          s.connect(g.channels.get('keys').input);s.start();
          // Repeated edits before rendering must retain exact nonunity gain and signed pan.
          for(let i=0;i<1000;i++)updateMix(c,g,p);
          const b=await c.startRendering();
          const channels=[...Array(2)].map((_,i)=>b.getChannelData(i));
          return {rows,first:channels.map(a=>a[0]),last:channels.map(a=>a.at(-1))};
        }''')
        assert all(r['peak'] == 0 for r in result['rows']), result
        import math
        for actual, expected in zip(result['first'], [.43*.6*math.cos(.2*math.pi/2), .43*.6*math.sin(.2*math.pi/2)]):
            assert abs(actual - expected) < 1e-5, result
        for actual, expected in zip(result['last'], [.43*.6*math.cos(.2*math.pi/2), .43*.6*math.sin(.2*math.pi/2)]):
            assert abs(actual - expected) < 1e-5, result
        print('Mix automation native PCM: exact muted startup (2 graphs, 1000 edits each), nonunity/signed pan passed', result, flush=True)
    finally:
        page.close()
