import { exportProjectFile, selectExportChannels } from './core/export-project.js';

self.onmessage = async ({ data: { file, rendered, mode } }) => {
  try {
    const result = rendered || await exportProjectFile(file);
    self.postMessage({ result: { ...result, blob: await selectExportChannels(result.blob, mode) } });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
