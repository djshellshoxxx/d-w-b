// A numerical draft belongs to the imported mix/version that was visible when
// editing began. Rebuilt rows and old track indices cannot address a new mix.
export function bindImportedExactControl({input, reset, read, capture, isCurrent, commit, defaultValue, report, draftChanged}) {
  let focused = null, draft = null, canceled = false;
  let lastValue = read();
  const clearDraft = () => { draft = null; draftChanged(false); };
  const restore = () => {
    const current = read();
    if (Number.isFinite(current)) lastValue = current;
    input.value = String(Number((lastValue * 100).toFixed(4)));
  };
  const apply = origin => {
    const raw = input.value.trim(), value = Number(raw);
    clearDraft();
    if (canceled || !input.isConnected || !isCurrent(origin)) {
      canceled = true;
      restore();report('The imported mix changed. Your unfinished control edit was canceled; please try again.');return false;
    }
    if (!raw || !Number.isInteger(value) || value < Number(input.min) || value > Number(input.max)) {
      restore();report(`Enter a whole percent from ${input.min}% to ${input.max}%.`);return false;
    }
    commit(value / 100, origin);
    focused = capture();
    restore();
    return true;
  };
  const begin = () => { if(!draft){focused=capture();canceled=false;} };
  input.addEventListener('focus', () => {if(!canceled)begin();});
  input.addEventListener('paste', begin);
  input.addEventListener('cut', begin);
  input.addEventListener('pointerdown', event => {if(event.button===0 && event.isPrimary!==false)begin();});
  input.addEventListener('input', () => {if(canceled){restore();return;}draft ??= focused ?? capture();draftChanged(true);});
  input.addEventListener('change', () => apply(draft ?? focused ?? capture()));
  input.addEventListener('blur', () => { focused = null;clearDraft();restore();canceled=true; });
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault();clearDraft();restore();canceled=true;input.blur(); }
    else if (event.key === 'Enter') { event.preventDefault();input.blur(); }
    else if(!event.repeat && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && (/^[0-9.+-]$/.test(event.key) || ['Backspace','Delete','ArrowUp','ArrowDown','Home','End'].includes(event.key))) begin();
  });
  reset.addEventListener('pointerdown', event => {if(event.button===0 && event.isPrimary!==false){clearDraft();restore();canceled=true;}});
  reset.title = `Reset to ${defaultValue * 100}%`;
  reset.addEventListener('click', () => {
    const origin = capture();
    canceled=false;clearDraft();
    if (!reset.isConnected || !isCurrent(origin)) { restore();report('The imported mix changed. Retry the control in the current mix.');return; }
    commit(defaultValue, origin);
    restore();
  });
  restore();
  return {cancel() {if(focused!==null||draft!==null)canceled=true;clearDraft();restore();}, sync() {if (input.ownerDocument?.activeElement !== input) restore();}};
}

// The paired native range follows the same lifetime fence. A detached old range
// may still deliver change after a row was removed or replaced.
export function bindImportedRangeControl({input, read, capture, isCurrent, commit, preview, report}) {
  let origin = null, canceled = false;
  const restore = () => { const value=read();if(Number.isFinite(value)){input.value=value;preview(value,false);} };
  const cancel = () => { canceled ||= origin !== null;origin=null;restore(); };
  const begin = () => { const candidate=capture();if(input.isConnected && isCurrent(candidate)){origin=candidate;canceled=false;}else cancel(); };
  input.addEventListener('focus',()=>{if(!canceled)begin();});
  input.addEventListener('pointerdown',event=>{if(event.button===0 && event.isPrimary!==false)begin();});
  input.addEventListener('pointercancel',cancel);
  input.addEventListener('blur',cancel);
  input.addEventListener('keydown',event=>{
    if(event.key==='Escape'){event.preventDefault();cancel();}
    else if(!event.repeat && ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(event.key))begin();
  });
  input.addEventListener('input',()=>{
    if(!origin && !canceled)begin();
    if(!origin || !input.isConnected || !isCurrent(origin)){cancel();report('The imported mix changed. Retry the control in the current mix.');return;}
    preview(Number(input.value),true);
  });
  input.addEventListener('change',()=>{
    if(!origin || canceled || !input.isConnected || !isCurrent(origin)){cancel();return;}
    const value=Number(input.value);
    if(!Number.isFinite(value)||value<Number(input.min)||value>Number(input.max)){cancel();return;}
    commit(value,origin);
    const next=capture();
    if(input.isConnected && isCurrent(next)){origin=next;canceled=false;}else cancel();
    restore();
  });
  return {cancel};
}
