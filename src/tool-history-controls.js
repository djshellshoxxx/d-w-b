// History remains whole-project snapshots. Labels describe the observed delta,
// so recovered/imported projects need no separate command metadata or schema.
const different = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
export function describeProjectEdit(before, after) {
  if (!before || !after) return 'project edit';
  const changes = [];
  if (before.name !== after.name) changes.push('project name');
  if (different(before.notes, after.notes)) changes.push('notes');
  if (different(before.drums, after.drums)) changes.push('drum pattern');
  if (different(before.master, after.master)) changes.push('master gain');
  if (different(before.instrument, after.instrument)) changes.push('instrument settings');
  if (different(before.settings, after.settings)) changes.push('project settings');
  if (different(before.transport, after.transport)) {
    const fields = Object.keys(after.transport ?? {}).filter(key => different(before.transport?.[key], after.transport[key]));
    changes.push(fields.length === 1 ? ({bpm:'tempo',loop:'loop',metronome:'metronome'}[fields[0]] ?? 'transport settings') : 'transport settings');
  }
  if (different(before.tracks, after.tracks)) {
    const tracks = (after.tracks ?? []).filter(track => different(track, before.tracks?.find(old => old.id === track.id)));
    if (tracks.length === 1 && before.tracks?.length === after.tracks?.length) {
      const track = tracks[0], old = before.tracks.find(item => item.id === track.id);
      const fields = old && Object.keys(track).filter(key => different(old[key], track[key]));
      const field = fields?.length === 1 ? fields[0] : 'settings';
      changes.push(`${track.name} ${field}`);
    } else changes.push('mixer settings');
  }
  return changes.length === 1 ? changes[0] : 'project edit';
}

export function historyButtonLabel(action, current, target) {
  const verb = action === 'undo' ? 'Undo' : 'Redo';
  if (!target) return verb;
  return `${verb} ${action === 'undo' ? describeProjectEdit(target, current) : describeProjectEdit(current, target)}`;
}

export function historyShortcut(event) {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.altKey || !(event.ctrlKey || event.metaKey)) return null;
  // A text editor's native history and range/number editing belong to that
  // control. Include composedPath to honor text controls inside shadow roots.
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
  if (path.some(node => node?.isContentEditable || node?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), dialog[open], [role="dialog"], [role="alertdialog"]'))) return null;
  const key = event.key?.toLowerCase();
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
  if (key === 'y' && !event.shiftKey) return 'redo';
  return null;
}

// Capture the focused element before disabling buttons: browsers may move it to
// body immediately. Only the retired active history control may move focus.
export function restoreHistoryFocus(previous, undo, redo) {
  if (previous === undo && undo.disabled && !redo.disabled) redo.focus({preventScroll:true});
  else if (previous === redo && redo.disabled && !undo.disabled) undo.focus({preventScroll:true});
}
