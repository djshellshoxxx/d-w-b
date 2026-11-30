import test from 'node:test';
import assert from 'node:assert/strict';
import { timelineViewport, pcmRangePeaks, dragStartFrame } from '../src/core/arrangement-view.js';

test('timeline fits exact frame duration and clamps fixed viewport to project bounds',()=>{
  assert.deepEqual(timelineViewport(8000,12000,'fit',55),{start:0,end:12000,span:12000,maxOffsetSeconds:0});
  assert.deepEqual(timelineViewport(8000,12000,'5',100),{start:440000,end:480000,span:40000,maxOffsetSeconds:55});
  assert.deepEqual(timelineViewport(48000,0,'fit'),{start:0,end:2880000,span:2880000,maxOffsetSeconds:0});
  assert.equal(timelineViewport(8000,1,'10',.123).start,984);
  assert.equal(timelineViewport(8000,1,'30',-2).start,0);
  for(const args of [[0,1,'fit'],[8000,480001,'fit'],[8000,1,'invalid'],[8000,1,'5',NaN]]){
    assert.throws(()=>timelineViewport(...args),RangeError);
  }
});

test('waveform retains extrema from only the selected range and both channels without mutation',()=>{
  const mono=Float32Array.from([1,.25,-.5,0,.75,-1]),before=mono.slice();
  assert.deepEqual(pcmRangePeaks([mono],1,5,2),[[-.5,.25],[0,.75]]);
  assert.deepEqual(mono,before);
  const left=Float32Array.from([0,.5,0]),right=Float32Array.from([0,-1,.25]);
  assert.deepEqual(pcmRangePeaks([left,right],0,3,1),[[-1,.5]]);
  assert.deepEqual(pcmRangePeaks([left,right],0,3,2),[[0,0],[-1,.5]]);
  assert.deepEqual(pcmRangePeaks([new Float32Array(2)],0,2),[[0,0],[0,0]]);
});

test('waveform resolution is bounded and rejects invalid PCM, ranges and columns',()=>{
  const long=new Float32Array(10001);long[10000]=1;long[2]=-1;
  const peaks=pcmRangePeaks([long],0,long.length);
  assert.equal(peaks.length,512);
  assert.equal(peaks[0][0],-1);assert.equal(peaks.at(-1)[1],1);
  for(const args of [[[long],1,1],[[long],0,long.length+1],[[long],0,2,513],[[long],0,2,0],[[long,new Float32Array(1)],0,2],[[Float32Array.of(NaN)],0,1]]){
    assert.throws(()=>pcmRangePeaks(...args),RangeError);
  }
});

test('drag uses frozen viewport scale, integer frames and timeline bounds',()=>{
  assert.equal(dragStartFrame(4000,40,800,40000,472000),6000);
  assert.equal(dragStartFrame(4000,-800,800,40000,472000),0);
  assert.equal(dragStartFrame(471999,100,800,40000,472000),472000);
  assert.equal(dragStartFrame(4000,0,800,40000,472000),4000);
  assert.equal(dragStartFrame(2,1,3,10,30),5);
  for(const args of [[0,1,0,10,20],[0,NaN,10,10,20],[1,1,10,0,20],[21,1,10,10,20],[0,1,10,10,-1]])assert.throws(()=>dragStartFrame(...args),RangeError);
});
