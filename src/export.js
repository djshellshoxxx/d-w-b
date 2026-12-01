import { exportProjectFile, exportFilename } from './core/export-project.js';

const $ = id => document.getElementById(id);
const input = $('export-file'), render = $('export-render'), link = $('export-download');
const status = $('export-status');
let file = null, busy = false, resultUrl = null, generation = 0;
function clearResult() {
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = null;
  link.removeAttribute('href');
  link.hidden = true;
}
function refresh() {
  input.disabled = busy;
  render.disabled = busy || !file;
}
input.addEventListener('change', () => {
  generation++;
  clearResult();
  file = input.files?.[0] ?? null;
  status.textContent = file ? 'Ready to render: ' + file.name : 'Select a supported file to begin.';
  refresh();
});
render.addEventListener('click', async () => {
  if (!file || busy) return;
  const selected = file, token = ++generation;
  clearResult();
  busy = true;
  refresh();
  status.textContent = 'Rendering locally…';
  try {
    const { name, blob, kind } = await exportProjectFile(selected);
    if (token !== generation) return;
    resultUrl = URL.createObjectURL(blob);
    link.href = resultUrl;
    link.download = exportFilename(name);
    link.hidden = false;
    status.textContent = kind + ' ready. Choose Download rendered WAV.';
  } catch (error) {
    if (token === generation) status.textContent = 'Render failed: ' + error.message;
  } finally {
    busy = false;
    refresh();
  }
});
window.addEventListener('pagehide', () => {
  generation++;
  clearResult();
  status.textContent = 'Render result cleared. Select Render WAV to try again.';
});
refresh();
