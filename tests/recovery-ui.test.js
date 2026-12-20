// Defensive regression tests for the actual editor import and recorder message handlers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as editorProject from '../src/core/editor-project.js';
import { TrimEditor } from '../src/core/trim-editor.js';
import { MEDIA_LIMITS, decodePcm16Wav } from '../src/core/media.js';
import { RecorderTake } from '../src/core/recorder-take.js';
import { encodeWav } from '../src/core/synthesis.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
function dom() {
  const nodes = new Map(), listeners = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, {value:'', dataset:{}, style:{setProperty(){}},
      parentElement:{style:{setProperty(){}}}, files:[], options:[],
      addEventListener(type, callback) { listeners.set(id + ':' + type, callback); },
      getContext() { return null; }, getBoundingClientRect() { return {width:0,height:0}; },
      hasPointerCapture() { return false; }, replaceChildren() {}, add() {}});
    return nodes.get(id);
  };
  return {element, listeners, document:{getElementById:element, querySelector:()=>null},
    window:{addEventListener(){}}, ResizeObserver:class {observe(){}}};
}
const constructors = {ArrayBuffer, Uint8Array, Float32Array, Blob, URL, setTimeout, clearTimeout, setInterval, clearInterval};
const wav = () => encodeWav({numberOfChannels:1, sampleRate:8000, length:8,
  getChannelData:()=>Float32Array.of(-.5,-.25,0,.25,.5,.25,0,-.25)}).arrayBuffer();

async function editorRig() {
  const ui = dom(), saved = [];
  let token = null, confirmCalls = 0;
  class EditorRecoveryStore {
    async read() { return {token,project:null}; }
    async save(project, expected) {
      assert.equal(expected, token);
      saved.push(editorProject.encodeEditorProject(project.editor, project.name));
      return token = String(saved.length);
    }
  }
  const source = readFileSync(new URL('../src/audio-editor.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '');
  const sandbox = {...ui, ...constructors, ...editorProject, TrimEditor, MEDIA_LIMITS, EditorRecoveryStore,
    confirm:()=>{confirmCalls++; return true;}, resumePreviewContext:async()=>{}};
  runInNewContext(source + '\nglobalThis.editorTest={checkpoint,state:()=>({editor,filename,dirty,recoveryReady,recoveryToken,editVersion})};', sandbox);
  await tick();
  return {...ui, saved, api:sandbox.editorTest, confirms:()=>confirmCalls,
    async import(name, bytes) {
      let reads = 0;
      const file = {name,size:bytes.byteLength,arrayBuffer:async()=>{reads++; return bytes;}};
      await ui.listeners.get('editor-file:change')({target:{files:[file],value:'selected'}});
      return reads;
    }};
}

test('editor rejects unsupported WAV names before reads or replacement, preserving recovery and history', async () => {
  const rig = await editorRig(), bytes = await wav();
  assert.equal(await rig.import('source.wav', bytes), 1);
  const editor = rig.api.state().editor;
  editor.trim(1,7); editor.gain(0,6,.5); editor.undo();
  await rig.api.checkpoint();
  const before = rig.api.state(), snapshot = editor.snapshot();
  for (const name of ['line\nbreak.wav','delete\x7f.wav','', 'a'.repeat(513), '😀'.repeat(257)]) {
    assert.equal(await rig.import(name, bytes), 0, JSON.stringify(name) + ' must be rejected before reading');
    assert.equal(rig.api.state().editor, editor);
    assert.deepEqual(editor.snapshot(), snapshot);
    assert.deepEqual(editor.originalBytes(), bytes);
    assert.deepEqual(rig.api.state(), before);
  }
  assert.equal(rig.confirms(), 0, 'rejected replacements never ask to discard existing edits');
  editor.redo();
  assert.equal(editor.canUndo, true);
});

test('editor accepts ordinary and exact UTF-16 boundary names without weakening portable v1/v2 files', async () => {
  const rig = await editorRig(), bytes = await wav();
  for (const name of ['ordinary.wav', 'a'.repeat(512), '😀'.repeat(256)]) {
    assert.equal(await rig.import(name, bytes), 1);
    await rig.api.checkpoint();
    const restored = editorProject.decodeEditorProject(rig.saved.at(-1));
    assert.equal(restored.name, name);
    assert.deepEqual(restored.editor.originalBytes(), bytes);
    assert.equal(rig.api.state().recoveryReady, true);
  }
});

async function recorderRig(priorTake = null) {
  const ui = dom(), saved = [];
  let releases = 0, Processor;
  class AudioWorkletProcessor {
    constructor() { this.port = {postMessage:(message,transfer=[])=>this.pending.push(structuredClone(message,{transfer}))}; this.pending=[]; }
  }
  runInNewContext(readFileSync(new URL('../src/recorder-worklet.js', import.meta.url),'utf8'),
    {AudioWorkletProcessor,Float32Array,registerProcessor:(_,value)=>{Processor=value;}});
  class AudioWorkletNode {
    constructor(context, name, options) {
      this.processor = new Processor(options);
      this.port = {postMessage:data=>this.processor.port.onmessage({data}),close(){}};
    }
    connect() {} disconnect() {}
  }
  const stream = {getTracks:()=>[{stop(){}}], getAudioTracks:()=>[{readyState:'live',addEventListener(){}}]};
  class AudioContext {
    constructor() {this.sampleRate=8000;this.state='running';this.destination={};this.audioWorklet={addModule:async()=>{}};}
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
    async close(){releases++;this.state='closed';}
  }
  class RecorderRecoveryStore {
    async read(){return {token:null,take:priorTake};}
    async save(bytes){saved.push(bytes);return String(saved.length);}
  }
  class RecorderDraftStore {async read(){return {token:null,take:null};}}
  const sandbox = {...ui,...constructors,RecorderTake,AudioContext,AudioWorkletNode,RecorderRecoveryStore,RecorderDraftStore,
    navigator:{mediaDevices:{enumerateDevices:async()=>[], getUserMedia:async()=>stream}},
    resumePreviewContext:async()=>{}, draftCheckpointDue:()=>false, Option:class {},confirm:()=>true};
  const source = readFileSync(new URL('../src/recorder.js',import.meta.url),'utf8')
    .replace(/^import .*;\n/gm,'').replaceAll('import.meta.url',JSON.stringify(new URL('../src/recorder.js',import.meta.url).href));
  runInNewContext(source+'\nglobalThis.recorderTest={start,stopCapture,state:()=>({active,last,saving})};',sandbox);
  await tick();
  await sandbox.recorderTest.start();
  const node = sandbox.recorderTest.state().active.node, processor = node.processor;
  const deliver = () => { const handler = node.port.onmessage; for (const data of processor.pending.splice(0)) handler({data}); };
  return {...ui,saved,api:sandbox.recorderTest,processor,deliver,releases:()=>releases,
    feed(channels){const output=new Float32Array(channels[0].length).fill(1);processor.process([channels],[[output]]);assert.ok(output.every(x=>x===0));}};
}

for (const reason of ['channel-change','limit','invalid-sample','stopped']) {
  test(`recorder queued ${reason} keeps authoritative terminal reason when Stop races delivery`, async () => {
    const rig = await recorderRig();
    const pcm=Float32Array.of(.25,-.5,.75,-1);
    if(reason==='limit')rig.processor.remaining=4;
    rig.feed(reason==='invalid-sample'?[Float32Array.of(...pcm,NaN)]:[pcm]);
    if(reason==='channel-change')rig.feed([Float32Array.of(0),Float32Array.of(0)]);
    if(reason==='stopped')rig.api.stopCapture();
    else {assert.equal(rig.processor.pending.at(-1).reason,reason);rig.api.stopCapture();}
    rig.deliver(); await tick();
    assert.equal(rig.api.state().active,null);
    assert.equal(rig.releases(),1);
    assert.equal(rig.saved.length,1);
    assert.equal(rig.api.state().last.frames,4);
    const decoded=decodePcm16Wav(rig.saved[0]);
    assert.deepEqual([...decoded.channels[0]],[8191/32768,-.5,24575/32768,-1]);
    const state=rig.element('rec-state').textContent, feedback=rig.element('rec-feedback').textContent;
    if(reason==='stopped')assert.equal(state,'Recording stopped.');
    else if(reason==='limit')assert.equal(state,'Recording reached the 60 second limit.');
    else {assert.equal(state,'Recording interrupted; captured portion retained.');assert.match(feedback,new RegExp(reason));}
    rig.api.stopCapture();rig.deliver();await tick();
    assert.equal(rig.releases(),1);assert.equal(rig.saved.length,1);
  });
}

test('recorder zero-frame invalid terminal is not relabeled as ordinary cancellation', async () => {
  const take=new RecorderTake(8000);take.append([Float32Array.of(.5)]);
  const prior=take.finish(), rig=await recorderRig(prior);
  rig.feed([Float32Array.of(NaN)]);
  rig.api.stopCapture();rig.deliver();await tick();
  assert.equal(rig.api.state().last,prior);
  assert.equal(rig.element('rec-state').textContent,'Recording unavailable or interrupted.');
  assert.match(rig.element('rec-feedback').textContent,/invalid-sample.*Previous take preserved/);
  assert.equal(rig.saved.length,0);assert.equal(rig.releases(),1);
});

test('recorder explicit stop acknowledgement retains a requested interruption reason', async () => {
  const rig=await recorderRig();
  rig.feed([Float32Array.of(.25)]);
  rig.api.stopCapture('Audio device interrupted');rig.deliver();await tick();
  assert.equal(rig.element('rec-state').textContent,'Recording interrupted; captured portion retained.');
  assert.match(rig.element('rec-feedback').textContent,/Audio device interrupted/);
  assert.equal(rig.saved.length,1);assert.equal(rig.releases(),1);
});
