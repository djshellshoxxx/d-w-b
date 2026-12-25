#!/usr/bin/env python3
"""Adversarial QA of the integrated rack page (I4): seeded fuzz and hostile input driven through the REAL app in Chromium.

Serves the repository with scripts/serve.mjs and attacks /bridge/ through `window.__dawRack` and the real BroadcastChannel.

  fuzz      4 seeds x 350 random rack commands (every command type, garbage arguments, project-owned knobs, flips, batches,
            patchbay / sidechain cabling) through __dawRack.dispatch: a refused command leaves the state object untouched, an
            accepted one leaves a valid, loop-free rack within the caps; the DOM holds exactly the units and cables of the state;
            undo-all returns to the start, redo-all to the end, a flush + reload shows the same rack; no console or page errors
  atomic    a batch that mixes a project-owned knob with an invalid rack edit is refused as a whole (tempo and undo depth unchanged)
  plugins   seeded load / unload / retry / editor / state / hash tamper / remove+add / undo / redo streams on both plug-in hosts
            with the real plug-ins: every host ends settled (never "loading" for ever), no console or page errors
  sync      hostile BroadcastChannel traffic from another same-origin page against the owner: oversize, bad envelope, forged host id,
            restore, nested batches, replay, a 1500-command flood (the owner must stay responsive and throttle), a coalesced
            parameter flood (a few undo steps, not hundreds), a viewer page that must ignore everything
  tamper    hostile stored records (IndexedDB) and a hostile legacy layout (localStorage) before boot: the page boots, shows a valid
            rack, is editable, reports it, and Object.prototype stays clean
  tabs      2 and 3 tabs of one session opened at the same moment, 4 trials each: exactly one owner, it is the one that can write the
            rack, viewers cannot; the owner closing hands over to a claiming viewer that can write and sees the earlier edit

Usage: python3 scripts/rack-fuzz-qa.py [--only fuzz,atomic,plugins,sync,tamper,tabs] [--seeds N]
Exit status is non-zero when a check fails. MIT licence.
"""
import argparse
import importlib.util
import json
from pathlib import Path
import sys
import time

from playwright.sync_api import sync_playwright

SCRIPTS = Path(__file__).resolve().parent


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


qa = load_module('rack_app_qa', 'rack-app-qa.py')
api, wait, poke, RUN = qa.api, qa.wait, qa.poke, qa.RUN
SCENARIOS = ['fuzz', 'atomic', 'plugins', 'sync', 'tamper', 'tabs']
BLANK = '/src/rack/app/README.md'  # any same-origin document: a page that can open BroadcastChannels and IndexedDB, nothing else
NOISE = ('DelayNode',)  # third-party Burns plug-ins print this

# ---------------------------------------------------------------- in-page fuzz

FUZZ = r'''
async ({ seed, ops }) => {
  const core = await import('/src/rack/core/rack-state.js');
  const patch = await import('/src/rack/core/patch-graph.js');
  const kinds = await import('/src/rack/core/device-kinds.js');
  const helpers = await import('/tests/rack-core-helpers.js');
  const r = helpers.xorshift(seed * 7919 + 1);
  const R = window.__dawRack;
  const sleep = ms => new Promise(res => setTimeout(res, ms));
  const problems = [];
  const counts = { ok: 0, refused: 0, project: 0, transient: 0, byType: {} };
  const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const audioPorts = state => {
    const outs = [], ins = [];
    for (const d of state.devices) for (const p of kinds.DEVICE_KINDS[d.kind].ports) if (p.type === 'audio') (p.dir === 'out' ? outs : ins).push({ device: d.id, port: p.id });
    return [outs, ins];
  };
  const command = state => {
    const roll = r();
    if (roll < 0.1) {
      const [type, id, param, lo, hi] = helpers.pick(r, [['setParam', 'bridge', 'tempo', 40, 240], ['setParam', 'mixer', 'gain3', 0, 1], ['setParam', 'mixer', 'pan2', -1, 1], ['setParam', 'mixer', 'master', 0, 1], ['setParam', 'synth', 'cutoff', 0, 1]]);
      counts.project++;
      const one = { type, id, param, value: lo + (hi - lo) * r() };
      return r() < 0.7 ? one : { type: 'batch', commands: [one, { type: 'bypass', id: 'eq', value: r() < 0.5 }] };
    }
    if (roll < 0.4) {
      const [outs, ins] = audioPorts(state);
      if (outs.length && ins.length) {
        const bias = list => { const hit = list.filter(x => /^(patchbay|comp)/.test(x.device) || x.port === 'sidechain'); return hit.length && r() < 0.6 ? helpers.pick(r, hit) : helpers.pick(r, list); };
        const k = r();
        if (k < 0.7) return { type: 'connect', from: bias(outs), to: bias(ins), ...(r() < 0.5 ? { replace: true } : {}), ...(r() < 0.1 ? { dualMono: true } : {}) };
        if (k < 0.8 && state.devices.length < 40) return { type: 'addDevice', kind: helpers.pick(r, ['patchbay', 'press-compressor', 'contour-eq', 'drift-delay', 'plugin-wclap', 'plugin-wam']), autoConnect: r() < 0.5 };
        if (state.cables.length) return { type: 'disconnect', id: helpers.pick(r, state.cables).id };
      }
    }
    return helpers.randomCommand(r, state, { transient: true });
  };
  for (let i = 0; i < ops; i++) {
    const before = R.state;
    const cmd = command(before);
    const type = cmd?.type ?? String(cmd);
    counts.byType[type] = (counts.byType[type] || 0) + 1;
    let res;
    try { res = R.dispatch(clone(cmd) ?? null); } catch (e) { problems.push(`op ${i} ${type}: dispatch threw ${e}`); continue; }
    if (res.ok) counts.ok++; else counts.refused++;
    if (res.transient) counts.transient++;
    if (!res.ok && R.state !== before) problems.push(`op ${i} ${type}: refused but the state object changed`);
    try {
      const state = R.state;
      core.validateRack(state);
      const loops = patch.findCycles(state);
      if (loops.length) problems.push(`op ${i} ${type}: feedback loop ${JSON.stringify(loops)}`);
      if (state.cables.length > 256 || state.devices.length > 64) problems.push(`op ${i}: caps exceeded`);
      if (R.undoDepth.rack > 100) problems.push(`op ${i}: rack undo depth ${R.undoDepth.rack}`);
    } catch (e) { problems.push(`op ${i} ${type} ${JSON.stringify(cmd).slice(0, 160)}: state invalid: ${e.message}`); break; }
    if (i % 15 === 0) await sleep(25);
  }
  return { counts, problems, devices: R.state.devices.length, cables: R.state.cables.length, undo: R.undoDepth };
}
'''

SESSION_ONLY = """(state) => JSON.stringify({ ...state, view: 'front', selection: [], devices: state.devices.map(({ side, ...rest }) => rest) })"""


def settle_ids(page, timeout=6000):
    """The DOM holds exactly the units and cables of the stored rack (a leak or a missing element is a failure)."""
    expr = """() => { const R = window.__dawRack; const units = new Set([...document.querySelectorAll('.dwb-unit[data-device]')].map(u => u.dataset.device));
      const cables = new Set([...document.querySelectorAll('.dwb-cable[data-id]')].map(c => c.dataset.id));
      const sd = R.state.devices.map(d => d.id), sc = R.state.cables.map(c => c.id);
      return { missingUnits: sd.filter(x => !units.has(x)), extraUnits: [...units].filter(x => !sd.includes(x)), missingCables: sc.filter(x => !cables.has(x)), extraCables: [...cables].filter(x => !sc.includes(x)) }; }"""
    end = time.time() + timeout / 1000
    last = None
    while time.time() < end:
        last = page.evaluate(expr)
        if not any(last.values()):
            return last
        page.wait_for_timeout(200)
    return last


def scenario_fuzz(browser, base, report, seeds):
    for seed in range(1, seeds + 1):
        context = browser.new_context(viewport={'width': 1440, 'height': 900})
        session = f'fz{RUN}-{seed}'
        page, watch = qa.open_rack(context, base, session, ignore=NOISE)
        page.wait_for_timeout(400)
        start = page.evaluate(f'(() => {{ const f = {SESSION_ONLY}; return f(window.__dawRack.state); }})()')
        out = page.evaluate(FUZZ, {'seed': seed, 'ops': 350})
        c = out['counts']
        report.check('fuzz', f'seed {seed}: {c["ok"] + c["refused"]} commands, {c["ok"]} accepted, {c["refused"]} refused, {c["project"]} project knobs, {len(c["byType"])} command types',
                     not out['problems'] and c['ok'] > 100 and c['refused'] > 40 and len(c['byType']) >= 18, '; '.join(out['problems'][:3]) or json.dumps(c)[:200])
        ids = settle_ids(page)
        report.check('fuzz', f'seed {seed}: the DOM holds exactly the units and cables of the state', not any(ids.values()), json.dumps(ids)[:300])
        end1 = page.evaluate(f'(() => {{ const f = {SESSION_ONLY}; return f(window.__dawRack.state); }})()')
        page.evaluate('window.__dawRack.flush()')
        page.reload()
        page.wait_for_function('window.__dawRack !== undefined', timeout=15000)
        page.evaluate('window.__dawRack.ready')
        page.wait_for_timeout(400)
        reloaded = page.evaluate(f'(() => {{ const f = {SESSION_ONLY}; return f(window.__dawRack.state); }})()')
        report.check('fuzz', f'seed {seed}: flush + reload shows the same rack', reloaded == end1)
        # History is capped at 100 steps, so undo-all is judged on a fresh history: 80 more operations from the reloaded rack.
        start = reloaded
        out2 = page.evaluate(FUZZ, {'seed': seed + 100, 'ops': 80})
        report.check('fuzz', f'seed {seed}: 80 more commands after the reload stay valid', not out2['problems'], '; '.join(out2['problems'][:3]))
        end = page.evaluate(f'(() => {{ const f = {SESSION_ONLY}; return f(window.__dawRack.state); }})()')
        undone = page.evaluate("""async () => { const R = window.__dawRack; let n = 0;
          while ((R.undoDepth.rack > 0 || R.undoDepth.project > 0) && n++ < 400) { const before = JSON.stringify(R.undoDepth); await R.undo(); if (JSON.stringify(R.undoDepth) === before) break; }
          return { n, depth: R.undoDepth }; }""")
        again = page.evaluate(f'(() => {{ const f = {SESSION_ONLY}; return f(window.__dawRack.state); }})()')
        report.check('fuzz', f'seed {seed}: undo-all ({undone["n"]} steps) returns the rack to the start', again == start and undone['depth']['rack'] == 0, f'depth {undone["depth"]}')
        redone = page.evaluate("""async () => { const R = window.__dawRack; let n = 0; while (n++ < 400) { const ok = await R.redo(); if (!ok) break; } return n; }""")
        final = page.evaluate(f'(() => {{ const f = {SESSION_ONLY}; return f(window.__dawRack.state); }})()')
        report.check('fuzz', f'seed {seed}: redo-all ({redone - 1} steps) returns the rack to the end', final == end)
        ids = settle_ids(page)
        report.check('fuzz', f'seed {seed}: after undo/redo the DOM still holds exactly the units and cables of the state', not any(ids.values()), json.dumps(ids)[:300])
        report.check('fuzz', f'seed {seed}: no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
        context.close()


def scenario_atomic(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    page, watch = qa.open_rack(context, base, f'atom{RUN}')
    page.wait_for_timeout(700)
    out = page.evaluate("""async () => { const R = window.__dawRack;
      const t0 = R.project.transport.bpm, u0 = R.undoDepth;
      const refused = R.dispatch({ type: 'batch', commands: [{ type: 'setParam', id: 'bridge', param: 'tempo', value: 93 }, { type: 'rename', id: 'ghost', name: 'x' }] });
      await new Promise(r => setTimeout(r, 300));
      const t1 = R.project.transport.bpm, u1 = R.undoDepth;
      const accepted = R.dispatch({ type: 'batch', commands: [{ type: 'setParam', id: 'bridge', param: 'tempo', value: 93 }, { type: 'bypass', id: 'eq', value: true }] });
      await new Promise(r => setTimeout(r, 400));
      return { refused, t0, t1, u0, u1, accepted, t2: R.project.transport.bpm, u2: R.undoDepth, bypassed: R.state.devices.find(d => d.id === 'eq').bypassed }; }""")
    report.check('atomic', 'a batch with an invalid rack part is refused as a whole', out['refused']['ok'] is False and out['t1'] == out['t0'] and out['u1'] == out['u0'], json.dumps(out)[:300])
    report.check('atomic', 'the same batch with a valid rack part applies both halves', out['accepted']['ok'] is True and out['t2'] == 93 and out['bypassed'] is True, json.dumps(out)[:300])
    report.check('atomic', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


PLUGFUZZ = r'''
async ({ seed, ops }) => {
  const helpers = await import('/tests/rack-core-helpers.js');
  const r = helpers.xorshift(seed * 104729);
  const R = window.__dawRack;
  const W = ['app.daewaeb.gain', 'org.rust-audio.clack.gain', 'uk.co.signalsmith.basics.chorus', 'uk.co.signalsmith.basics.limiter', 'uk.co.signalsmith-audio.plugins.example-note-plugin', 'app.daewaeb.synth', 'nope.nothing'];
  const M = ['com.sequencerParty.simpleDelay', 'com.sequencerParty.synth101', 'app.daewaeb.gain', 'bogus'];
  const hosts = () => R.state.devices.filter(d => d.kind === 'plugin-wclap' || d.kind === 'plugin-wam');
  const problems = [], pend = [], counts = {};
  for (let i = 0; i < ops; i++) {
    if (!hosts().length) R.dispatch({ type: 'addDevice', kind: r() < 0.5 ? 'plugin-wclap' : 'plugin-wam', autoConnect: true });
    const hs = hosts();
    if (!hs.length) { problems.push('no host and cannot add one'); break; }
    const h = helpers.pick(r, hs);
    const op = helpers.pick(r, ['load', 'load', 'load', 'unload', 'retry', 'open', 'close', 'save', 'param', 'tamper', 'removeAdd', 'undo', 'redo', 'flush', 'wait', 'flip', 'loadBogus']);
    counts[op] = (counts[op] || 0) + 1;
    let p;
    try {
      if (op === 'load') p = R.actions.run(h.id, 'plugin-load', { pluginId: helpers.pick(r, h.kind === 'plugin-wam' ? M : W) });
      else if (op === 'loadBogus') p = R.actions.run(h.id, helpers.pick(r, ['plugin-load', 'plugin-load-url', 'plugin-load-file', 'plugin-param', 'plugin-open']), helpers.pick(r, [null, 5, 'x', { pluginId: 5 }, { url: 'javascript:alert(1)' }, { url: 'data:text/javascript,1' }, { file: {} }, { id: '__proto__', value: 1 }, { value: 1e999 }]));
      else if (op === 'unload') p = R.actions.run(h.id, 'plugin-unload', {});
      else if (op === 'retry') p = R.actions.run(h.id, 'plugin-retry', {});
      else if (op === 'open') p = R.actions.run(h.id, 'plugin-open', {});
      else if (op === 'close') p = R.actions.run(h.id, 'plugin-close', {});
      else if (op === 'save') p = R.actions.run(h.id, 'plugin-save', {});
      else if (op === 'param') p = R.actions.run(h.id, 'plugin-param', { id: '0', value: r() });
      else if (op === 'tamper' && h.plugin) p = R.dispatch({ type: 'setPlugin', id: h.id, plugin: { ...h.plugin, assetSha256: 'f'.repeat(64) } });
      else if (op === 'removeAdd') { R.dispatch({ type: 'removeDevice', id: h.id }); p = R.dispatch({ type: 'addDevice', kind: h.kind, id: h.id, autoConnect: r() < 0.5 }); }
      else if (op === 'undo') p = R.undo();
      else if (op === 'redo') p = R.redo();
      else if (op === 'flush') p = R.flush();
      else if (op === 'flip') p = R.dispatch({ type: 'flip', id: h.id, side: helpers.pick(r, ['front', 'rear', null]) });
      else await new Promise(res => setTimeout(res, 100 + r() * 400));
    } catch (e) { problems.push(`op ${op} threw ${e}`); }
    if (p && typeof p.then === 'function') pend.push(p.catch(e => problems.push(`op ${op} rejected ${e}`)));
    await new Promise(res => setTimeout(res, 10 + r() * 60));
  }
  const done = await Promise.race([Promise.all(pend).then(() => true), new Promise(res => setTimeout(() => res(false), 40000))]);
  if (!done) problems.push('operations did not settle within 40 s');
  return { problems, counts };
}
'''


def scenario_plugins(browser, base, report, seeds):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    page, watch = qa.open_rack(context, base, f'plug{RUN}', ignore=NOISE)
    page.wait_for_timeout(400)
    poke(page)
    wait(page, "r.audio.phase === 'ready'", 15000)
    for seed in range(1, max(2, seeds // 2) + 1):
        out = page.evaluate(PLUGFUZZ, {'seed': seed, 'ops': 130})
        report.check('plugins', f'seed {seed}: {sum(out["counts"].values())} plug-in operations ({len(out["counts"])} kinds) complete without throwing or hanging', not out['problems'], '; '.join(out['problems'][:3]))
        page.wait_for_timeout(1500)
        stuck = None
        end = time.time() + 20
        while time.time() < end:
            stuck = page.evaluate("""() => { const R = window.__dawRack; return R.state.devices.filter(d => d.kind === 'plugin-wclap' || d.kind === 'plugin-wam')
              .map(d => ({ id: d.id, stored: Boolean(d.plugin), s: R.live.status[d.id] || null }))
              .filter(x => x.s && (x.s.busy || x.s.state === 'loading' || (x.stored && x.s.state === 'empty') || (!x.stored && x.s.state !== 'empty')))
              .map(x => [x.id, x.stored, x.s.state, x.s.busy]); }""")
            if not stuck:
                break
            page.wait_for_timeout(500)
        report.check('plugins', f'seed {seed}: every host settles (no "loading" for ever, status follows the stored plug-in)', not stuck, json.dumps(stuck))
        ok = page.evaluate("""() => { const R = window.__dawRack; return R.audio.phase === 'ready' && R.audio.context === 'running' && R.audio.report.errors.length === 0; }""")
        report.check('plugins', f'seed {seed}: the audio runtime is still running without errors', ok, page.evaluate('JSON.stringify(window.__dawRack.audio.report.errors)'))
    report.check('plugins', 'no console or page errors', not watch.errors, '; '.join(watch.errors[:3]))
    context.close()


# ---------------------------------------------------------------- hostile channel traffic

HOSTILE = r'''
window.__hostile = (session) => {
  const ch = new BroadcastChannel('daewaeb-rack:' + session);
  const inbox = [];
  ch.onmessage = e => inbox.push(e.data);
  const env = (type, fields = {}, sender = 'evil-1', over = {}) => ({ app: 'daewaeb', proto: 'rack', v: 1, session, sender, type, ...fields, ...over });
  return { ch, inbox, env, send: m => ch.postMessage(m), results: () => inbox.filter(m => m.type === 'rack-result') };
};
'''


def scenario_sync(browser, base, report):
    context = browser.new_context(viewport={'width': 1440, 'height': 900})
    session = f'syn{RUN}'
    owner, w_owner = qa.open_rack(context, base, session)
    owner.wait_for_timeout(500)
    viewer, w_viewer = qa.open_rack(context, base, session)
    wait(viewer, 'r.owner === false')
    evil = context.new_page()
    evil.goto(base + BLANK)
    evil.evaluate(HOSTILE)
    evil.evaluate(f"window.h = window.__hostile('{session}'); h.send(h.env('rack-hello', {{ kind: 'viewer' }}))")
    evil.wait_for_timeout(500)
    host_id = evil.evaluate("(h.inbox.find(m => m.type === 'rack-state') || {}).sender")
    report.check('sync', 'a hello is answered with the rack by the owner only', bool(host_id) and evil.evaluate("h.inbox.filter(m => m.type === 'rack-state').every(m => m.sender === arguments[0])" if False else "h.inbox.filter(m => m.type === 'rack-state').length") == 1)
    snapshot = lambda: owner.evaluate("JSON.stringify([window.__dawRack.state, window.__dawRack.project.transport.bpm])")
    before = snapshot()
    undo_before = owner.evaluate('window.__dawRack.undoDepth')
    send = lambda js, arg=None: evil.evaluate(js, arg)
    # Everything below must change nothing.
    send("h.send(h.env('rack-command', { requestId: 'big', revision: 0, command: { type: 'rename', id: 'eq', name: 'x'.repeat(70000) } }))")
    send("h.send(h.env('rack-hello', { kind: 'viewer' }, 'evil-2', { proto: 'x' }))")
    send("h.send(h.env('rack-hello', { kind: 'viewer' }, 'evil-3', { v: 2 }))")
    send("h.send(h.env('rack-hello', { kind: 'viewer', extra: 1 }, 'evil-4'))")
    send("h.send(h.env('rack-hello', { kind: 'viewer' }, 'evil-5', { session: 'another' }))")
    send("h.send(h.env('rack-command', { requestId: 'rs', revision: 0, command: { type: 'restore', state: { version: 1, cabinets: [], devices: [], cables: [] } } }))")
    send("h.send(h.env('rack-command', { requestId: 'rb', revision: 0, command: { type: 'batch', commands: [{ type: 'restore', state: {} }] } }))")
    send("h.send(h.env('rack-command', { requestId: 'nest', revision: 0, command: { type: 'batch', commands: [{ type: 'batch', commands: [{ type: 'batch', commands: [{ type: 'batch', commands: [] }] }] }] } }))")
    send("h.send(h.env('rack-command', { requestId: 'sel', revision: 0, command: { type: 'select', ids: ['eq'] } }))")
    send("h.send(h.env('rack-command', { requestId: 'stale', revision: 0, command: { type: 'removeDevice', id: 'eq' } }))")
    send("h.send(JSON.parse('{\"app\":\"daewaeb\",\"proto\":\"rack\",\"v\":1,\"session\":\"' + arguments[0] + '\",\"sender\":\"evil-6\",\"type\":\"rack-command\",\"requestId\":\"pp\",\"revision\":0,\"command\":{\"type\":\"rename\",\"id\":\"eq\",\"name\":\"x\",\"__proto__\":{\"polluted\":1}}}'))" if False else "h.send(JSON.parse('{\"app\":\"daewaeb\",\"proto\":\"rack\",\"v\":1,\"session\":\"' + h.ch.name.split(':')[1] + '\",\"sender\":\"evil-6\",\"type\":\"rack-command\",\"requestId\":\"pp\",\"revision\":0,\"command\":{\"type\":\"rename\",\"id\":\"eq\",\"name\":\"x\",\"__proto__\":{\"polluted\":1}}}'))")
    send("(host) => h.send(h.env('rack-command', { requestId: 'forge', revision: 0, command: { type: 'bypass', id: 'eq', value: true } }, host))", host_id)
    send("h.send(h.env('rack-state', { revision: 99, state: { version: 1 } }, 'evil-7'))")
    send("h.send(h.env('rack-result', { to: 'evil-1', requestId: 'x', ok: true, revision: 0 }, 'evil-8'))")
    evil.wait_for_timeout(700)
    report.check('sync', 'oversize, bad proto/version/session/extra keys, restore, nested batches, __proto__, forged host id, wrong direction: the rack is untouched',
                 snapshot() == before and owner.evaluate('window.__dawRack.undoDepth') == undo_before, owner.evaluate('JSON.stringify(window.__dawRack.sync)'))
    report.check('sync', 'a remote select and a stale structural command are refused with an answer', evil.evaluate("h.results().filter(m => ['sel', 'stale'].includes(m.requestId)).every(m => m.ok === false)") and evil.evaluate("h.results().filter(m => ['sel', 'stale'].includes(m.requestId)).length") == 2,
                 evil.evaluate("JSON.stringify(h.results().map(m => [m.requestId, m.ok, m.error]))"))
    report.check('sync', 'Object.prototype is clean in the owner after a __proto__ command', owner.evaluate("({}).polluted === undefined && !('polluted' in Object.prototype)"))
    # Replay: an explicit value is idempotent; a toggle is not (documented limit of the protocol).
    eq_before = owner.evaluate("window.__dawRack.state.devices.find(d => d.id === 'eq').bypassed")
    for _ in range(3):
        send("h.send(h.env('rack-command', { requestId: 'same', revision: 0, command: { type: 'bypass', id: 'eq', value: true } }))")
    evil.wait_for_timeout(500)
    report.check('sync', 'replaying a command with an explicit value is idempotent', owner.evaluate("window.__dawRack.state.devices.find(d => d.id === 'eq').bypassed") is True and eq_before is False)
    # Coalescing: a stream of knob moves on one parameter is a few undo steps, not hundreds.
    depth0 = owner.evaluate('window.__dawRack.undoDepth.rack')
    param = owner.evaluate("Object.keys(window.__dawRack.state.devices.find(d => d.id === 'eq').params)[0]")
    send("(p) => { for (let i = 0; i < 60; i++) h.send(h.env('rack-command', { requestId: 'k' + i, revision: 0, command: { type: 'setParam', id: 'eq', param: p, value: (i % 10) / 10 * 6 - 3 } })); }", param)
    evil.wait_for_timeout(1200)
    depth1 = owner.evaluate('window.__dawRack.undoDepth.rack')
    report.check('sync', '60 remote moves of one knob add at most 2 rack undo steps (they cannot push the user\'s history out)', depth1 - depth0 <= 2, f'{depth0} -> {depth1}')
    # Flood: the owner stays responsive and throttles by handling time.
    stats0 = owner.evaluate('window.__dawRack.sync')
    t0 = time.time()
    send("() => { for (let i = 0; i < 1500; i++) h.send(h.env('rack-command', { requestId: 'fl' + i, revision: 0, command: { type: 'setParam', id: 'bridge', param: 'tempo', value: 60 + (i % 100) } }, 'flood-1')); }")
    slowest = 0.0
    drained = None
    for _ in range(40):
        s = time.time()
        stats = owner.evaluate('window.__dawRack.sync')
        slowest = max(slowest, time.time() - s)
        if stats['commands'] - stats0['commands'] + (stats['rejected'] - stats0['rejected']) >= 1400:
            drained = time.time() - t0
            break
        evil.wait_for_timeout(100)
    stats = owner.evaluate('window.__dawRack.sync')
    report.check('sync', f'a 1500-command flood is drained in {drained and round(drained, 1)} s and the owner never blocks for more than 3 s (slowest round trip {slowest:.2f} s)',
                 drained is not None and drained < 12 and slowest < 3, json.dumps(stats))
    flood_busy = evil.evaluate("h.results().filter(m => /busy/.test(m.error || '')).length")
    handled = stats['commands'] - stats0['commands']
    cut = (stats['rejected'] - stats0['rejected']) + stats.get('throttled', 0)
    report.check('sync', f'the flood is cut off: {handled} of 1500 commands applied, {cut} dropped or answered busy ({stats.get("throttled", 0)} by the handling-time budget)',
                 handled < 400 and cut > 1100 and flood_busy == stats.get('throttled', 0), json.dumps(stats))
    evil.wait_for_timeout(1500)
    report.check('sync', 'the owner is still the owner and can edit afterwards', owner.evaluate("window.__dawRack.dispatch({ type: 'bypass', id: 'comp' }).ok") is True)
    vs = viewer.evaluate('window.__dawRack.sync')
    report.check('sync', 'the viewer page accepted nothing (only the owner answers) and its rack did not move', vs['accepted'] == 0 and vs['commands'] == 0 and viewer.evaluate("window.__dawRack.state.devices.find(d => d.id === 'eq').bypassed") is False, json.dumps(vs))
    report.check('sync', 'no console or page errors', not w_owner.errors and not w_viewer.errors, '; '.join((w_owner.errors + w_viewer.errors)[:3]))
    context.close()


# ---------------------------------------------------------------- tampered stored state

def planted_values():
    return [
        ('a 6 MB string', "'x'.repeat(6 * 1024 * 1024)"),
        ('a number', '7'), ('null', 'null'), ('an array', '[1, 2, 3]'), ('an empty object', '({})'),
        ('a foreign record', "({ format: 'someone.else', version: 1 })"),
        ('a future version', '({ ...good, version: 99 })'),
        ('a bad token', "({ ...good, token: 'not hex' })"),
        ('a huge revision', '({ ...good, revision: 2 ** 40 })'),
        ('latest is text', "({ ...good, latest: 'text' })"),
        ('latest json 3 MB', "({ ...good, latest: entry('x'.repeat(3 * 1024 * 1024)) })"),
        ('latest json truncated', '({ ...good, latest: entry(good.latest.json.slice(0, 200)) })'),
        ('latest json with __proto__ / constructor', """({ ...good, latest: entry('{"version":1,"cabinets":[],"devices":[],"cables":[],"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}}}') })"""),
        ('latest json a depth bomb', "({ ...good, latest: entry('['.repeat(5000) + ']'.repeat(5000)) })"),
        ('latest json with a feedback loop', "({ ...good, latest: entry(JSON.stringify({ ...JSON.parse(good.latest.json), cables: [{ id: 'a', from: { device: 'eq', port: 'out' }, to: { device: 'comp', port: 'in' } }, { id: 'b', from: { device: 'comp', port: 'out' }, to: { device: 'eq', port: 'in' } }] })) })"),
        ('a plug-in state over the cap', "({ ...good, latest: entry(JSON.stringify({ ...JSON.parse(good.latest.json), devices: JSON.parse(good.latest.json).devices.map(d => d.id === 'wclap' ? { ...d, plugin: { adapter: 'wclap', pluginId: 'x', version: '1', assetSha256: 'ab'.repeat(32), state: 'QUJD'.repeat(40000) } } : d) })) })"),
        ('previous is garbage', "({ ...good, previous: { json: 5 } })"),
        ('both unreadable', "({ ...good, latest: entry('{'), previous: entry('[') })"),
        ('extra keys', '({ ...good, extra: 1 })'),
    ]


IDB_PUT = r'''
async ({ key, expr }) => {
  const open = () => new Promise((resolve, reject) => { const r = indexedDB.open('daewaeb-rack', 1); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  const db = await open();
  const read = () => new Promise((resolve, reject) => { const t = db.transaction('racks', 'readonly').objectStore('racks').get(key); t.onsuccess = () => resolve(t.result); t.onerror = () => reject(t.error); });
  const good = await read();
  const entry = json => ({ json, savedAt: new Date().toISOString() });
  const value = new Function('good', 'entry', `return ${expr};`)(good, entry);
  await new Promise((resolve, reject) => { const tx = db.transaction('racks', 'readwrite'); tx.objectStore('racks').put(value, key); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });
  db.close();
  return true;
}
'''


def scenario_tamper(browser, base, report):
    for index, (label, expr) in enumerate(planted_values()):
        context = browser.new_context(viewport={'width': 1280, 'height': 800})
        session = f'tam{RUN}-{index}'
        page, watch = qa.open_rack(context, base, session)
        page.wait_for_timeout(300)
        page.evaluate("window.__dawRack.dispatch({ type: 'bypass', id: 'eq', value: true })")
        page.evaluate('window.__dawRack.flush()')
        page.close()
        planter = context.new_page()
        planter.goto(base + BLANK)
        try:
            planter.evaluate(IDB_PUT, {'key': f'rack:{session}', 'expr': expr})
        except Exception as error:  # noqa: BLE001
            report.add('tamper', f'{label}: could not plant the record', 'FAIL', str(error)[:200])
            context.close()
            continue
        planter.close()
        page, watch = qa.open_rack(context, base, session)
        page.wait_for_timeout(700)
        facts = page.evaluate("""() => { const R = window.__dawRack; let valid = true; try { JSON.stringify(R.state); } catch { valid = false; }
          const r = R.dispatch({ type: 'bypass', id: 'comp', value: true });
          return { devices: R.state.devices.length, owner: R.owner, writable: R.writable, editable: r.ok === true, tray: R.tray.map(t => t.code), polluted: ({}).polluted !== undefined || 'polluted' in Object.prototype,
            units: document.querySelectorAll('.dwb-unit[data-device]').length }; }""")
        report.check('tamper', f'{label}: boots a valid, editable rack ({facts["devices"]} units, tray {facts["tray"] or "silent"})',
                     facts['devices'] >= 1 and facts['units'] >= 1 and facts['editable'] and facts['owner'] and facts['writable'] and not facts['polluted'] and not watch.errors,
                     json.dumps(facts) + ' ' + '; '.join(watch.errors[:2]))
        context.close()
    # The legacy Effects layout lives in localStorage.
    for index, text in enumerate(["'x'.repeat(200000)", "'{'", """'{"version":1,"chain":["a"],"devices":[{"id":"a","kind":"eq","__proto__":{"polluted":1}}]}'""", "'['.repeat(3000) + ']'.repeat(3000)", "'null'", """'{"format":"daewaeb.effects","layout":5}'"""]):
        context = browser.new_context(viewport={'width': 1280, 'height': 800})
        context.add_init_script(f"try {{ localStorage.setItem('daewaeb:effects-layout:v1', {text}); }} catch (e) {{}}")
        page, watch = qa.open_rack(context, base, f'tamleg{RUN}-{index}')
        page.wait_for_timeout(500)
        facts = page.evaluate("() => ({ devices: window.__dawRack.state.devices.length, owner: window.__dawRack.owner, polluted: ({}).polluted !== undefined, tray: window.__dawRack.tray.map(t => t.code) })")
        report.check('tamper', f'hostile legacy Effects layout #{index + 1}: boots, owner, clean prototype ({facts["tray"] or "silent"})', facts['devices'] >= 1 and facts['owner'] and not facts['polluted'] and not watch.errors, json.dumps(facts) + ' ' + '; '.join(watch.errors[:2]))
        context.close()


# ---------------------------------------------------------------- concurrent tabs

def scenario_tabs(browser, base, report):
    for count in (2, 3):
        bad = []
        for trial in range(4):
            context = browser.new_context(viewport={'width': 1000, 'height': 700})
            context.add_init_script(qa.REAL_ACTIVATION)
            session = f'tabs{RUN}-{count}-{trial}'
            pages = [context.new_page() for _ in range(count)]
            for page in pages:
                page.goto(f'{base}/bridge/?session={session}', wait_until='commit')
            for page in pages:
                page.wait_for_function('window.__dawRack !== undefined', timeout=20000)
                page.evaluate('window.__dawRack.ready')
            pages[0].wait_for_timeout(1800)
            rows = [page.evaluate('({ owner: window.__dawRack.owner, writable: window.__dawRack.writable })') for page in pages]
            owners = [i for i, row in enumerate(rows) if row['owner']]
            ok = len(owners) == 1 and rows[owners[0]]['writable'] is True and all(not row['writable'] for i, row in enumerate(rows) if i not in owners)
            if not ok:
                bad.append(rows)
                context.close()
                continue
            owner = pages[owners[0]]
            viewers = [p for i, p in enumerate(pages) if i != owners[0]]
            refused = [api(v, "r.dispatch({ type: 'bypass', id: 'eq', value: true })")['ok'] is False for v in viewers]
            edited = api(owner, "r.dispatch({ type: 'bypass', id: 'eq', value: true })")['ok'] is True
            owner.evaluate('window.__dawRack.flush()')
            if not (all(refused) and edited):
                bad.append(['edit', refused, edited])
            owner.close()
            heir = viewers[0]
            heir.wait_for_timeout(500)
            heir.evaluate('window.__dawRack.claim()')
            try:
                wait(heir, 'r.owner === true && r.writable === true', 15000)
                inherited = api(heir, "r.state.devices.find(d => d.id === 'eq').bypassed") is True
                still = api(heir, "r.dispatch({ type: 'bypass', id: 'comp', value: true })")['ok'] is True
                if not (inherited and still):
                    bad.append(['heir', inherited, still])
            except Exception as error:  # noqa: BLE001
                bad.append(['heir never became owner+writer', str(error)[:100]])
            context.close()
        report.check('tabs', f'{count} tabs opened at once x 4 trials: one owner that can write, viewers cannot, the heir inherits the edit and can write', not bad, json.dumps(bad)[:400])


# ---------------------------------------------------------------- main

def run(only, seeds):
    report = qa.Report()
    child, base = qa.serve()
    try:
        with sync_playwright() as playwright:
            browser = qa.launch_chromium(playwright)
            try:
                table = {
                    'fuzz': lambda: scenario_fuzz(browser, base, report, seeds),
                    'atomic': lambda: scenario_atomic(browser, base, report),
                    'plugins': lambda: scenario_plugins(browser, base, report, seeds),
                    'sync': lambda: scenario_sync(browser, base, report),
                    'tamper': lambda: scenario_tamper(browser, base, report),
                    'tabs': lambda: scenario_tabs(browser, base, report),
                }
                for name in only:
                    if name in table:
                        print(f'== {name}', flush=True)
                        qa.guarded(report, name, name, table[name])
            finally:
                browser.close()
    finally:
        child.terminate()
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--only', default=','.join(SCENARIOS))
    parser.add_argument('--seeds', type=int, default=4)
    args = parser.parse_args()
    report = run([s for s in args.only.split(',') if s], args.seeds)
    print(f"\n{report.count('PASS')} passed, {report.count('FAIL')} failed, {report.count('INFO')} info, {report.count('SKIP')} skipped")
    for row in report.rows:
        if row['status'] == 'FAIL':
            print(f"  FAIL {row['group']}: {row['name']} - {row['detail']}")
    sys.exit(1 if report.count('FAIL') else 0)


if __name__ == '__main__':
    main()
