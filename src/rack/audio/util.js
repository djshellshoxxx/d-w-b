// Small WebAudio helpers shared by the rack runtime and its adapters: glitch-free
// parameter ramps, port nodes, real-data meters, bounded base64 and id checks.
// Pure functions over an injected context; no globals, no DOM. Licence: MIT.

/** Every gain/pan change ramps over this many seconds (no clicks). */
export const RAMP_SECONDS = 0.008;
/** Hard bounds mirrored from RACK_ARCHITECTURE.md section 3. */
export const MAX_DEVICES = 64;
export const MAX_CABLES = 256;
/** Largest plugin state blob accepted from persisted rack state (base64 chars). */
export const MAX_STATE_BASE64 = 512 * 1024;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** True for ids that are well formed and cannot poison an object lookup. */
export function isSafeId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value) && !FORBIDDEN_KEYS.has(value);
}

/** True when `key` must never be used as a plain-object key. */
export function isForbiddenKey(key) {
  return typeof key === 'string' && FORBIDDEN_KEYS.has(key);
}

/** @returns {number} value limited to [min, max]; NaN becomes min. */
export function clamp(value, min, max) {
  if (!(value >= min)) return min;
  return value > max ? max : value;
}

/** Finite number or the fallback. */
export function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A fresh prototype-less dictionary. */
export function dict() {
  return Object.create(null);
}

/**
 * Ramp an AudioParam to `value` without a click: hold the present value, then
 * ramp linearly. Falls back to an immediate set on minimal param objects.
 * @param {AudioParam} param
 * @param {number} value
 * @param {number} now audio-clock time
 * @param {number} [seconds]
 */
export function ramp(param, value, now, seconds = RAMP_SECONDS) {
  if (!param) return;
  if (typeof param.linearRampToValueAtTime !== 'function' || !(seconds > 0)) {
    if (typeof param.setValueAtTime === 'function') param.setValueAtTime(value, now);
    else param.value = value;
    return;
  }
  param.cancelScheduledValues?.(now);
  param.setValueAtTime(param.value, now);
  param.linearRampToValueAtTime(value, now + seconds);
}

/**
 * Unity gain node used as a jack: every cable terminates on one of these.
 * Stereo jacks force an explicit stereo layout so a mono cable becomes
 * dual-mono instead of left-only.
 * @param {BaseAudioContext} context
 * @param {1|2} [channels]
 */
export function createPortNode(context, channels = 2) {
  const node = context.createGain();
  node.gain.value = 1;
  if (channels === 2) {
    node.channelCount = 2;
    node.channelCountMode = 'explicit';
    node.channelInterpretation = 'speakers';
  }
  return node;
}

/**
 * A meter reading real samples from an AnalyserNode (mono downmix of the tapped
 * node). Silent or detached analysers read zero; nothing is ever synthesised.
 * @param {BaseAudioContext} context
 * @param {AudioNode} [source] node to tap (analyser is not connected onward)
 * @returns {{analyser: AnalyserNode, read: () => {peak:number, rms:number}}}
 */
export function createMeter(context, source = null) {
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0;
  if (source) source.connect(analyser);
  return { analyser, read: () => readAnalyser(analyser) };
}

const scratch = new WeakMap();

/** Peak and RMS of the analyser's latest time-domain window. */
export function readAnalyser(analyser) {
  if (!analyser || typeof analyser.getFloatTimeDomainData !== 'function') return { peak: 0, rms: 0 };
  const size = analyser.fftSize || 1024;
  let buffer = scratch.get(analyser);
  if (!buffer || buffer.length !== size) {
    buffer = new Float32Array(size);
    scratch.set(analyser, buffer);
  }
  analyser.getFloatTimeDomainData(buffer);
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) {
    const v = buffer[i];
    if (!Number.isFinite(v)) continue;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sum += v * v;
  }
  return { peak, rms: Math.sqrt(sum / buffer.length) };
}

/** Disconnect a node from everything, ignoring already-detached nodes. */
export function safeDisconnect(node, destination) {
  if (!node || typeof node.disconnect !== 'function') return;
  try {
    if (destination === undefined) node.disconnect();
    else node.disconnect(destination);
  } catch { /* Not connected (or context closed): nothing to undo. */ }
}

/**
 * Encode bytes as base64 without relying on Buffer or btoa availability.
 * @param {Uint8Array} bytes
 */
export function bytesToBase64(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63];
    out += i + 1 < bytes.length ? alphabet[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? alphabet[n & 63] : '=';
  }
  return out;
}

/** True for a MIDI message that can only end notes: note-off, note-on at velocity 0, all sound off (CC 120) and all notes off (CC 123). */
export function endsNotes({ status, d1, d2 }) {
  const type = status & 0xf0;
  return type === 0x80 || (type === 0x90 && d2 === 0) || (type === 0xb0 && (d1 === 120 || d1 === 123));
}

/**
 * Decode base64 to bytes; null for malformed input or beyond MAX_STATE_BASE64.
 * @param {unknown} text
 * @returns {Uint8Array|null}
 */
export function base64ToBytes(text) {
  if (typeof text !== 'string' || text.length > MAX_STATE_BASE64 || text.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const n = (alphabet.indexOf(text[i]) << 18) | (alphabet.indexOf(text[i + 1]) << 12)
      | ((text[i + 2] === '=' ? 0 : alphabet.indexOf(text[i + 2])) << 6)
      | (text[i + 3] === '=' ? 0 : alphabet.indexOf(text[i + 3]));
    if (o < bytes.length) bytes[o++] = (n >> 16) & 255;
    if (o < bytes.length) bytes[o++] = (n >> 8) & 255;
    if (o < bytes.length) bytes[o++] = n & 255;
  }
  return bytes;
}
