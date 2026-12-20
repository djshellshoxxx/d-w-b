import { exportProjectFile, exportFilename } from './core/export-project.js';

const $ = id => document.getElementById(id);
const input = $('export-file'), render = $('export-render'), link = $('export-download');
const status = $('export-status'), channels = $('export-channels'), cancel = $('export-cancel');
let current = null, resultUrl = null;

// Front-panel readouts (styling hooks only). The status line stays the live region; these mirror it for sighted users.
const rack = $('export-rack');
const KINDS = [[/\.daewaeb-bridge$/i, 'Bridge bundle'], [/\.daewaeb\.json$/i, 'Composition'], [/\.daewaeb-mix$/i, 'Media mix'], [/\.daewaeb-arrangement$/i, 'Arrangement'], [/\.daewaeb-edit$/i, 'Edited audio'], [/\.wav$/i, 'PCM16 WAV']];
const OUTPUTS = { original: 'L · R', mono: 'L+R ÷ 2', left: 'L ONLY', right: 'R ONLY' };
const text = (id, value) => { const el = $(id); if (el) el.textContent = value; };
const bytes = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
function setState(state) {
  rack?.setAttribute('data-state', state);
  text('export-lcd-state', state.toUpperCase());
}
function showFile(file) {
  text('export-lcd-file', file ? file.name : 'No file');
  text('export-lcd-kind', file ? (KINDS.find(([pattern]) => pattern.test(file.name))?.[1] || 'Unknown') : '—');
  text('export-lcd-size', file ? bytes(file.size) : '—');
}
function showOutput() {
  text('export-lcd-out', OUTPUTS[channels.value] || '');
  channels.closest('.export-module')?.setAttribute('data-mode', channels.value);
}

function clearResult() {
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = null;
  link.removeAttribute('href');
  link.hidden = true;
}

function refresh() {
  input.disabled = channels.disabled = Boolean(current);
  render.disabled = Boolean(current) || !input.files?.length;
  cancel.disabled = !current || current.cancelled;
  $('export-progress').hidden = !current;
}

function ready() {
  clearResult();
  const file = input.files?.[0];
  status.textContent = file ? 'Ready to render: ' + file.name : 'Select a supported file to begin.';
  showFile(file);
  showOutput();
  setState(file ? 'ready' : 'idle');
  refresh();
}
input.addEventListener('change', ready);
channels.addEventListener('change', ready);

function finish(job) {
  job.worker?.terminate();
  if (current === job) current = null;
  refresh();
}

function publishResult(result) {
  resultUrl = URL.createObjectURL(result.blob);
  link.href = resultUrl;
  link.download = exportFilename(result.name);
  link.hidden = false;
  status.textContent = result.kind + ' ready. Choose Download rendered WAV.';
  text('export-lcd-size', bytes(input.files?.[0]?.size || 0) + ' → ' + bytes(result.blob.size));
  setState('done');
}

function stopJob() {
  if (!current) return;
  current.cancelled = true;
  // OfflineAudioContext has no abort. Drain one native render before accepting
  // another. PCM workers can release their allocations immediately.
  if (current.worker) finish(current);
  else refresh();
  status.textContent = 'Render cancelled.';
  setState('cancelled');
}
cancel.addEventListener('click', stopJob);

render.addEventListener('click', async () => {
  const file = input.files?.[0], mode = channels.value;
  if (!file || current) return;
  clearResult();
  const job = { cancelled: false, worker: null };
  current = job;
  refresh();
  status.textContent = 'Rendering locally…';
  setState('rendering');
  try {
    // Native Web Audio synthesis must run on the window. PCM file parsing,
    // mixing, encoding and channel conversion run in a disposable local worker.
    const native = /\.daewaeb(?:\.json|-bridge)$/i.test(file.name);
    const rendered = native ? await exportProjectFile(file) : null;
    if (job.cancelled) { finish(job); return; }
    if (rendered && mode === 'original') {
      publishResult(rendered);
      finish(job);
      return;
    }
    const worker = job.worker = new Worker(new URL('./export-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      if (current !== job || job.cancelled) return;
      try {
        if (data.error) throw new Error(data.error);
        publishResult(data.result);
      } catch (error) { status.textContent = 'Render failed: ' + error.message; setState('failed'); }
      finally { finish(job); }
    };
    worker.onerror = worker.onmessageerror = event => {
      if (current !== job) return;
      status.textContent = 'Render failed: ' + (event.message || 'The local renderer could not start.');
      setState('failed');
      finish(job);
    };
    worker.postMessage(rendered ? { rendered, mode } : { file, mode });
  } catch (error) {
    if (!job.cancelled) { status.textContent = 'Render failed: ' + error.message; setState('failed'); }
    finish(job);
  }
});

window.addEventListener('pagehide', () => {
  stopJob();
  clearResult();
  status.textContent = 'Render result cleared. Select Render WAV to try again.';
  setState(input.files?.length ? 'ready' : 'idle');
});
showOutput();
refresh();
