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
  control.addEventListener('change', () => {
    try {
      adopt({ ...project.instrument, [field]: field === 'waveform' ? control.value : control.valueAsNumber });
      status('Sound updated. Play a note to audition.');
    } catch (error) { refresh(); status(error.message); }
  });
}
$('instrument-reset').addEventListener('click', () => { adopt(defaults); status('Default sound restored.'); });
const names = ['C4','C♯4','D4','D♯4','E4','F4','F♯4','G4','G♯4','A4','A♯4','B4','C5'];
for (const [index, name] of names.entries()) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'button'; button.textContent = name;
  button.addEventListener('click', async () => {
    const token = ++generation;
    engine.panic();
    try {
      await engine.preview(60 + index, 0.8, 1);
      if (token === generation) status('Audition: ' + name);
    } catch (error) { if (token === generation) status('Audio unavailable: ' + error.message); }
  });
  $('instrument-keys').append(button);
}
$('instrument-stop').addEventListener('click', () => { generation++; engine.panic(); status('Sound stopped.'); });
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
