// Tests for the AudioEngine routing seam: routed graphs, adopted contexts, attach/detach. MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AudioEngine } from '../src/core/engine.js';
import { createGraph, updateMix, voiceBus, clickBus, mediaBus } from '../src/core/synthesis.js';
import { createProject } from '../src/core/project.js';
import { FakeContext, wired } from './rack-audio-fake.js';

const project = () => createProject();

test('default graph is unchanged: strips and master reach the destination', () => {
  const ctx = new FakeContext();
  const graph = createGraph(ctx, project(), true);
  assert.equal(graph.routed, undefined);
  assert.equal(graph.sources, undefined);
  for (const channel of graph.channels.values()) assert.ok(wired(channel.input, ctx.destination));
  assert.ok(wired(graph.master, ctx.destination));
  assert.equal(voiceBus(graph, 'keys'), graph.channels.get('keys').input);
  assert.equal(clickBus(graph), graph.master);
  assert.equal(mediaBus(graph), graph.master);
});

test('routed graph wires nothing to the destination or the master', () => {
  const ctx = new FakeContext();
  const graph = createGraph(ctx, project(), true, { routed: true });
  assert.equal(graph.routed, true);
  assert.deepEqual([...graph.sources.keys()].sort(), ['click', 'drums', 'keys', 'media']);
  for (const bus of graph.sources.values()) assert.equal(bus.out.size, 0, 'buses start unpatched');
  for (const [, channel] of graph.channels) {
    assert.ok(!wired(channel.input, ctx.destination), 'strip is not on the destination');
    assert.ok(!wired(channel.input, graph.master), 'strip is not summed into the master');
  }
  assert.ok(!wired(graph.master, ctx.destination));
  assert.equal(graph.routing.master.input, graph.master);
  assert.equal(graph.routing.master.output, graph.analyser);
  assert.equal(graph.routing.strips.get('keys').input, graph.channels.get('keys').input);
  assert.equal(voiceBus(graph, 'drums'), graph.sources.get('drums'));
  assert.equal(clickBus(graph), graph.sources.get('click'));
  assert.equal(mediaBus(graph), graph.sources.get('media'));
});

test('options other than routed:true leave the graph historical', () => {
  const ctx = new FakeContext();
  for (const options of [undefined, null, {}, { routed: false }, { routed: 1 }, { routed: 'true' }]) {
    const graph = createGraph(ctx, project(), false, options);
    assert.equal(graph.routed, undefined);
    assert.ok(wired(graph.master, ctx.destination));
  }
});

test('external solo silences project strips when an extra channel is soloed', () => {
  const ctx = new FakeContext();
  const p = project();
  const graph = createGraph(ctx, p, true, { routed: true });
  updateMix(ctx, graph, p, false);
  assert.equal(graph.channels.get('keys').gain.gain.value, p.tracks[0].gain);
  graph.externalSolo = true;
  updateMix(ctx, graph, p, false);
  assert.equal(graph.channels.get('keys').gain.gain.value, 0);
  assert.equal(graph.channels.get('drums').gain.gain.value, 0);
});

const engines = [];
test.afterEach(async () => {
  while (engines.length) await engines.pop().close();
});

function engineWith(context) {
  const engine = new AudioEngine({ context });
  engine.setProject(project());
  engines.push(engine);
  return engine;
}

test('engine adopts the owner context, routes voices to buses and never closes it', async () => {
  const ctx = new FakeContext();
  const engine = engineWith(ctx);
  assert.equal(engine.context, ctx);
  assert.equal(engine.routing, null);
  const routing = engine.attachRouting({});
  assert.ok(routing);
  assert.equal(engine.graph.routed, true);
  await engine.preview(60, 0.8, 0.2);
  const keysBus = routing.sources.get('keys');
  const feeders = ctx.nodes.filter(node => node.out.has(keysBus));
  assert.ok(feeders.length >= 1, 'preview voice envelope feeds the keys bus');
  assert.ok(!wired(keysBus, ctx.destination), 'nothing is patched, so nothing reaches the destination');
  await engine.close();
  assert.notEqual(ctx.state, 'closed', 'an adopted context belongs to the page');
});

test('a context created by the engine is still closed by the engine', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  try {
    engine.setProject(project());
    await engine.start();
    const ctx = engine.context;
    await engine.close();
    assert.equal(ctx.state, 'closed');
  } finally {
    globalThis.AudioContext = previous;
  }
});

test('attachRouting reports the routing to the router on every rebuild and on detach', () => {
  const ctx = new FakeContext();
  const engine = engineWith(ctx);
  const seen = [];
  const router = { onRouting: routing => seen.push(routing) };
  const first = engine.attachRouting(router);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], first);
  engine.attachRouting(router);
  assert.equal(seen.length, 2, 're-attach reports again without rebuilding');
  assert.equal(engine.routing, first);
  engine.detachRouting();
  assert.equal(seen.at(-1), null);
  assert.equal(engine.routing, null);
  assert.ok(wired(engine.graph.master, ctx.destination), 'default wiring is back');
  engine.detachRouting();
});

test('detaching restores the historical graph for new voices', async () => {
  const ctx = new FakeContext();
  const engine = engineWith(ctx);
  engine.attachRouting();
  engine.detachRouting();
  await engine.preview(64, 0.7, 0.2);
  const strip = engine.graph.channels.get('keys').input;
  assert.ok(ctx.nodes.some(node => node.out.has(strip)), 'voice lands on the strip input again');
  assert.ok(wired(strip, ctx.destination));
});

test('attachRouting before a context exists routes the graph once it is created', async () => {
  const previous = globalThis.AudioContext;
  globalThis.AudioContext = FakeContext;
  const engine = new AudioEngine();
  engines.push(engine);
  try {
    engine.setProject(project());
    const seen = [];
    assert.equal(engine.attachRouting({ onRouting: r => seen.push(r) }), null);
    await engine.start();
    assert.equal(engine.graph.routed, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0], engine.routing);
  } finally {
    globalThis.AudioContext = previous;
  }
});

test('attachRouting rejects a missing project and a closed engine; adoptContext rejects junk', async () => {
  const ctx = new FakeContext();
  const bare = new AudioEngine({ context: ctx });
  engines.push(bare);
  assert.throws(() => bare.attachRouting(), /Load a project/);
  assert.throws(() => bare.adoptContext({}), /AudioContext/);
  assert.throws(() => bare.adoptContext(null), /AudioContext/);
  const engine = engineWith(new FakeContext());
  assert.throws(() => engine.adoptContext(new FakeContext()), /already has/);
  engine.adoptContext(engine.context);
  await engine.close();
  assert.throws(() => engine.attachRouting(), /closed/);
});

test('routing rebuild while playing pauses and keeps the position', async () => {
  const ctx = new FakeContext();
  const engine = engineWith(ctx);
  await engine.start();
  ctx.currentTime = 0.5;
  assert.equal(engine.playing, true);
  engine.attachRouting();
  assert.equal(engine.playing, false);
  assert.ok(engine.getStats().beat > 0.5, 'transport position is kept');
  await engine.close();
});

test('routing setExternalSolo refreshes the strips', () => {
  const ctx = new FakeContext();
  const engine = engineWith(ctx);
  const routing = engine.attachRouting();
  assert.ok(engine.graph.channels.get('keys').gain.gain.value > 0);
  routing.setExternalSolo(true);
  assert.equal(engine.graph.channels.get('keys').gain.gain.value, 0);
  routing.setExternalSolo(false);
  assert.ok(engine.graph.channels.get('keys').gain.gain.value > 0);
});

test('routed adoption rollback disconnects every source, preserves the host context and recovers only on explicit start', async () => {
  const context = new FakeContext();
  context.close = () => assert.fail('an adopted context stays with the audio host');
  const engine = engineWith(context);
  const seen = [];
  engine.attachRouting({ onRouting: r => seen.push(r) });
  await engine.preview(60);
  const oldProject = engine.project;
  const graph = engine.graph;
  const next = structuredClone(oldProject);
  next.master.gain = 0.2;
  graph.channels.get('keys').pan.pan.setTargetAtTime = () => { throw Error('adoption failure'); };
  graph.master.gain.setValueAtTime = () => { throw Error('rollback failure'); };
  assert.throws(() => engine.setProject(next), /adoption failure/);
  assert.equal(engine.project, oldProject);
  assert.equal(engine.context, null);
  assert.equal(engine._voices.size, 0);
  assert.equal(engine._midiQueue.length, 0);
  assert.equal(seen.at(-1), null);
  for (const source of graph.sources.values()) assert.equal(source.out.size, 0);
  await engine._retirement.promise;
  assert.equal(context.state, 'running');
  assert.equal(engine.playing, false);
  await engine.start();
  assert.equal(engine.context, context);
  assert.notEqual(engine.graph, graph);
  assert.equal(engine.graph.routed, true);
  assert.equal(seen.at(-1), engine.routing);
  engine.stop();
});
