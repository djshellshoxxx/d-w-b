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

function refresh() {
  for (const field of fields) $('instrument-' + field).value = project.instrument[field];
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
  engine.panic();
  try {
    await engine.preview(12 * (octave + 1) + index, 0.8, 1);
    if (token === generation) status('Audition: ' + name);
  } catch (error) { if (token === generation) status('Audio unavailable: ' + error.message); }
}
for (const [index, shortcut] of [...shortcuts].entries()) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button';
  button.setAttribute('aria-keyshortcuts', shortcut.toUpperCase());
  const label = document.createElement('span');
  const binding = document.createElement('kbd');
  binding.textContent = shortcut.toUpperCase();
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
