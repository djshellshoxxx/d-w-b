// Exact percent controls share the mixer's existing commands and authority fences.
// An unfinished draft belongs to its original authority, even after reconnect.
export function bindExactMixerControl({input, reset, read, defaultValue, authority, sameAuthority, submit, report, draftChanged}) {
  reset.title = `Reset to ${Number((defaultValue * 100).toFixed(4))}%`;
  let focusAuthority = null;
  let draftAuthority = null;
  const restore = () => { input.value = String(Number((read() * 100).toFixed(4))); input.setCustomValidity(''); };
  const clearDraft = () => { draftAuthority = null; draftChanged(false); };
  input.addEventListener('focus', () => { focusAuthority = authority(); });
  input.addEventListener('input', () => {
    draftAuthority ??= focusAuthority ?? authority();
    input.setCustomValidity('');
    draftChanged(true, draftAuthority);
  });
  input.addEventListener('change', () => {
    const origin = draftAuthority ?? focusAuthority ?? authority();
    const text = input.value.trim();
    const percent = Number(text);
    clearDraft();
    if (!sameAuthority(origin, authority()) || !['standalone', 'connected'].includes(origin.mode)) {
      restore();
      report('Project ownership changed or is unavailable. Retry the edit in the current workspace.');
      return;
    }
    if (!text || !Number.isInteger(percent) || percent < Number(input.min) || percent > Number(input.max)) {
      restore();
      report(`Enter a whole percent from ${input.min}% to ${input.max}%.`);
      return;
    }
    submit(percent / 100, origin);
  });
  input.addEventListener('keydown', event => {
    // Leave browser text-editing shortcuts intact. Escape cancels the draft;
    // Enter commits through the native change-on-blur path exactly once.
    if (event.key === 'Escape') { event.preventDefault(); restore(); clearDraft(); input.blur(); }
    else if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
  });
  input.addEventListener('blur', () => { focusAuthority = null; clearDraft(); restore(); });
  reset.addEventListener('click', () => {
    clearDraft();
    input.setCustomValidity('');
    submit(defaultValue, authority());
  });
  return {sync() { if (document.activeElement !== input) restore(); }};
}
