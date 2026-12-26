// Transient clip selection and edit intent; never serialized with the project.
export function createClipSelection(read) {
  let selected = null, epoch = 0;
  const indexOf = id => read().tracks.findIndex(track => track.id === id);
  return {
    get id() { return selected; },
    select(id) {
      if (id !== null && indexOf(id) < 0) return false;
      if (id !== selected) { selected = id; epoch++; }
      return true;
    },
    reconcile() { if (selected !== null && indexOf(selected) < 0) { selected = null; epoch++; } },
    capture(id) { return { id, epoch, revision: read().revision }; },
    resolve(intent) {
      const state = read();
      if (!intent || state.busy || intent.epoch !== epoch || intent.revision !== state.revision) return -1;
      return indexOf(intent.id);
    },
  };
}
