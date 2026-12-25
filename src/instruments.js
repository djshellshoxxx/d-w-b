import { AudioEngine } from './core/engine.js';
import { createProject, validateInstrument } from './core/project.js';
import { encodeInstrumentPreset, readInstrumentPreset } from './core/instrument-preset.js';
import { downloadBlob } from './core/project-controller.js';

const $ = id => document.getElementById(id);
const fields = ['waveform', 'attack', 'release', 'cutoff'];
const project = createProject();
project.notes = [];
project.drums = [];
const defaults = { ...project.instrument };
const engine = new AudioEngine();
engine.setProject(project);
let generation = 0;
const status = message => { $('instrument-status').textContent = message; };

// Hardware-style dials: a pointer-only companion to each number field. The field stays the focusable,
// labelled control (keyboard, typed entry, screen readers); the dial only mirrors and edits its value.
function bindKnobs() {
  if (typeof document.querySelectorAll !== 'function') return [];
  const coarse = Boolean(globalThis.matchMedia?.('(pointer: coarse)').matches);
  return [...document.querySelectorAll('.hw-knob')].map(knob => {
    const input = $(knob.dataset.for);
    const min = Number(input.min), max = Number(input.max), step = Number(input.step) || 0.001;
    const decimals = (String(step).split('.')[1] || '').length;
    const log = knob.dataset.curve === 'log';
    const clamp = t => Math.min(1, Math.max(0, t));
    const toT = value => clamp(log ? Math.log(value / min) / Math.log(max / min) : (value - min) / (max - min));
    const fromT = t => log ? min * (max / min) ** t : min + t * (max - min);
    const sync = () => knob.style.setProperty('--t', String(Number.isFinite(input.valueAsNumber) ? toT(input.valueAsNumber) : 0));
    let drag = null;
    knob.addEventListener('pointerdown', event => {
      if (event.button > 0 || input.matches(':disabled')) return;
      event.preventDefault();
      generation++;
      knob.setPointerCapture?.(event.pointerId);
      drag = { y: event.clientY, t: toT(input.valueAsNumber), moved: false };
    });
    knob.addEventListener('pointermove', event => {
      if (!drag) return;
      drag.t = clamp(drag.t + (drag.y - event.clientY) / (coarse ? 160 : 200) * (event.shiftKey ? 0.1 : 1));
      drag.y = event.clientY;
      const value = Math.min(max, Math.max(min, Math.round(fromT(drag.t) / step) * step)).toFixed(decimals);
      if (Number(value) === input.valueAsNumber) return;
      drag.moved = true;
      input.value = value;
      sync();
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const release = () => {
      if (!drag) return;
      const { moved } = drag;
      drag = null;
      if (moved) input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    knob.addEventListener('pointerup', release);
    knob.addEventListener('pointercancel', release);
    knob.addEventListener('dblclick', () => { input.focus(); input.select?.(); });
    input.addEventListener('input', sync);
    return { sync };
  });
}
const knobs = bindKnobs();

function refresh() {
  for (const field of fields) $('instrument-' + field).value = project.instrument[field];
  $('instrument-wave-glyph').setAttribute('data-wave', project.instrument.waveform);
  for (const knob of knobs) knob.sync();
}
function adopt(instrument) {
  const validated = validateInstrument(instrument);
  generation++;
  engine.panic();
  project.instrument = validated;
  engine.setProject(project);
  refresh();
}
for (const field of fields) {
  const control = $('instrument-' + field);
  // A slow preset read must not refresh a control underneath a gesture or
  // typed draft before its change event commits the new sound.
  for (const type of ['pointerdown', 'input']) control.addEventListener(type, () => { generation++; });
  control.addEventListener('change', () => {
    try {
      adopt({ ...project.instrument, [field]: field === 'waveform' ? control.value : control.valueAsNumber });
      status('Sound updated. Play a note to audition.');
    } catch (error) { refresh(); status(error.message); }
  });
}
$('instrument-reset').addEventListener('click', () => { adopt(defaults); status('Default sound restored.'); });
const pitchNames = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B', 'C'];
const shortcuts = 'awsedftgyhujk';
const keys = $('instrument-keys');
const octaveControl = $('instrument-octave');
let octave = Number(octaveControl.value);

function noteName(index) {
  return pitchNames[index] + (index === 12 ? octave + 1 : octave);
}
function labelKeys() {
  Array.from(keys.children).forEach((button, index) => {
    const name = noteName(index);
    button.firstChild.textContent = name;
    button.setAttribute('aria-label', name);
  });
}
async function audition(index) {
  const name = noteName(index);
  const token = ++generation;
  flash(index);
  engine.panic();
  try {
    await engine.preview(12 * (octave + 1) + index, 0.8, 1);
    if (token === generation) status('Audition: ' + name);
  } catch (error) { if (token === generation) status('Audio unavailable: ' + error.message); }
}
// Piano layout classes: white keys get a column (key-w1..8), black keys the boundary they straddle (key-b1..6).
const blackKeys = new Set([1, 3, 6, 8, 10]);
let whiteCount = 0;
let litKey = null, litTimer = 0;
function flash(index) {
  clearTimeout(litTimer);
  if (litKey) litKey.className = litKey.className.replace(' is-playing', '');
  litKey = keys.children[index];
  litKey.className += ' is-playing';
  litTimer = setTimeout(() => { litKey.className = litKey.className.replace(' is-playing', ''); litKey = null; }, 420);
}
for (const [index, shortcut] of [...shortcuts].entries()) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button key ' + (blackKeys.has(index) ? 'key-black key-b' + whiteCount : 'key-white key-w' + ++whiteCount);
  button.setAttribute('aria-keyshortcuts', shortcut.toUpperCase());
  const label = document.createElement('span');
  const binding = document.createElement('kbd');
  // Shortcut hint is generated content (tools.css `kbd::before`), so the key's visible text equals its accessible
  // name (WCAG 2.5.3); aria-keyshortcuts already announces the shortcut.
  binding.setAttribute('data-key', shortcut.toUpperCase());
  binding.setAttribute('aria-hidden', 'true');
  button.append(label, document.createTextNode(' '), binding);
  button.addEventListener('click', () => audition(index));
  keys.append(button);
}
function stopSound() {
  generation++;
  engine.panic();
  status('Sound stopped.');
}
keys.addEventListener('keydown', event => {
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.isComposing || event.repeat) return;
  if (event.key === 'Escape') { event.preventDefault(); stopSound(); return; }
  const index = shortcuts.indexOf(event.key.toLowerCase());
  if (event.key.length !== 1 || index === -1) return;
  event.preventDefault();
  keys.children[index].focus({ preventScroll: true });
  audition(index);
});
octaveControl.addEventListener('change', () => {
  stopSound();
  octave = Number(octaveControl.value);
  labelKeys();
  status('Audition range: C' + octave + '–C' + (octave + 1) + '.');
});
labelKeys();
$('instrument-stop').addEventListener('click', stopSound);
$('instrument-save').addEventListener('click', () => {
  downloadBlob(new Blob([encodeInstrumentPreset(project.instrument)], { type: 'application/json' }), 'sound.daewaeb-instrument');
  status('Preset downloaded.');
});
$('instrument-file').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  const token = ++generation;
  try {
    const instrument = await readInstrumentPreset(file);
    if (token !== generation) return;
    adopt(instrument);
    status('Preset opened. Play a note to audition.');
  } catch (error) { if (token === generation) status('Preset rejected: ' + error.message); }
});
function meter() {
  $('instrument-peak').value = Math.min(1, engine.getStats().peak);
  requestAnimationFrame(meter);
}
window.addEventListener('pagehide', event => {
  generation++;
  engine.panic();
  if (!event.persisted) engine.close().catch(() => {});
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { generation++; engine.panic(); status('Sound stopped.'); }
});
refresh();
for (const id of ['instrument-controls','instrument-audition','instrument-presets']) $(id).disabled = false;
status('Ready. Choose a note to enable audio.');
requestAnimationFrame(meter);
