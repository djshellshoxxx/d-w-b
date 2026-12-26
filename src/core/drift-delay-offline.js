// Offline Drift delay stages: a dedicated worker, or the same kernel in short main-thread turns when the browser has no
// Worker. Cancelling, a failure, a malformed reply or a silent worker always terminates it and publishes nothing. MIT.
import { checkDriftDelayParams, createDriftDelayState, driftDelayBlock } from './drift-delay.js';

/** A worker that finishes no stage within this time has failed (a 60 s stereo stage takes well under a second). */
const STAGE_TIMEOUT_MS = 30000;
/** Main-thread fallback: frames per step, and how long steps may run before the page gets a turn. */
const CHUNK_FRAMES = 8192;
const TURN_MS = 8;

function assertAudio(channels, frames, count, message) {
  const valid = Array.isArray(channels) && channels.length === count &&
    channels.every(channel => channel instanceof Float32Array && channel.length === frames && channel.every(Number.isFinite));
  if (!valid) throw new Error(message);
}

function defaultWorker() {
  if (typeof Worker !== 'function') return null;
  return new Worker(new URL('./drift-delay-worker.js', import.meta.url), { type: 'module' });
}

function runWorker(worker, job, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    let watchdog = null, settled = false;
    const settle = (finish, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      signal?.removeEventListener('abort', abort);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      finish(value);
    };
    const fail = message => settle(reject, new Error(message));
    const abort = () => settle(reject, signal.reason);
    const watch = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(fail, timeoutMs, 'The delay renderer stopped responding.');
    };
    let finished = 0;
    worker.onmessage = ({ data }) => {
      if (settled) return;
      if (data?.stage === finished && finished < job.stages.length) { finished++; watch(); return; }
      if (typeof data?.error === 'string') { fail(data.error); return; }
      try {
        if (finished !== job.stages.length) throw new Error('The delay renderer sent an incomplete result.');
        assertAudio(data?.channels, job.frames, job.channels.length, 'The delay renderer sent invalid audio.');
      } catch (error) { settle(reject, error); return; }
      settle(resolve, data.channels);
    };
    worker.onerror = event => { event?.preventDefault?.(); fail(event?.message || 'The delay renderer could not start.'); };
    worker.onmessageerror = () => fail('The delay renderer sent an unreadable result.');
    signal?.addEventListener('abort', abort, { once: true });
    watch();
    try {
      const { channels, rate, stages } = job;
      worker.postMessage({ channels, rate, stages }, channels.map(channel => channel.buffer));
    } catch (error) { settle(reject, error); }
  });
}

async function runInTurns({ channels, rate, stages, frames }, signal) {
  let turn = performance.now();
  for (const { time, feedback, width, mix } of stages) {
    const state = createDriftDelayState(rate, channels.length);
    for (let at = 0; at < frames; at += CHUNK_FRAMES) {
      driftDelayBlock(state, channels, channels, at, Math.min(frames, at + CHUNK_FRAMES), time, feedback, width, mix);
      if (performance.now() - turn < TURN_MS) continue;
      await new Promise(resolve => setTimeout(resolve, 0));
      signal?.throwIfAborted();
      turn = performance.now();
    }
  }
  return channels;
}

/**
 * Run consecutive Drift delays over PCM. The caller's channels are copied, never changed or detached.
 * @param {Float32Array[]} channels one or two of equal length, finite samples
 * @param {number} rate sample rate (Hz)
 * @param {Array<{time:number, feedback:number, width:number, mix:number}>} stages in signal order
 * @param {{signal?:AbortSignal, createWorker?:()=>Worker|null, timeoutMs?:number}} [options]
 *   createWorker returning null (or throwing) means workers are unavailable
 * @returns {Promise<Float32Array[]>}
 */
export async function renderDriftDelays(channels, rate, stages, { signal, createWorker = defaultWorker, timeoutMs = STAGE_TIMEOUT_MS } = {}) {
  signal?.throwIfAborted();
  const count = channels?.length;
  const frames = channels?.[0]?.length;
  if ((count !== 1 && count !== 2) || !(frames > 0)) throw new RangeError('Drift delay needs one or two channels of audio.');
  assertAudio(channels, frames, count, 'Effect input contained invalid audio.');
  if (!Number.isFinite(rate) || rate < 3000 || rate > 768000) throw new RangeError('Drift delay sample rate is invalid.');
  if (!Array.isArray(stages) || !stages.length) throw new RangeError('Drift delay needs at least one stage.');
  const job = { channels: channels.map(channel => channel.slice()), rate, stages: stages.map(checkDriftDelayParams), frames };
  let worker = null;
  try { worker = createWorker(); } catch { /* Workers are blocked here: use the page thread. */ }
  return worker ? runWorker(worker, job, signal, timeoutMs) : runInTurns(job, signal);
}
