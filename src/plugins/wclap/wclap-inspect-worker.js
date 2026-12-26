// Throwaway module Worker that instantiates a WCLAP once to read its descriptors, ports and parameters (see inspectWclap in wclap-node.mjs).
// It exists so a hostile module that loops forever in its init code can be killed with Worker.terminate() instead of freezing the page.
import { inspectCompiled } from './wclap-node.mjs';

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ ok: true, result: inspectCompiled(data.module, data.info, data.maximumMemoryPages) });
  } catch (error) {
    self.postMessage({ ok: false, error: String((error && error.message) || error).slice(0, 400) });
  }
};
