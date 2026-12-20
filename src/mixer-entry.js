// Keep the existing Bridge-aware synth mixer and imported-media workspace isolated.
import { bindKnobDrag, createDial } from './knob-drag.js';

if (new URL(location.href).searchParams.get('media') === '1') {
  await import('./mixer-media.js');
} else {
  // Hardware skin for the built-in mixer: each channel's pan slider gets a rotary-knob graphic. tools.js owns the
  // strips and keeps driving the same <input id="*-pan"> and <output id="*-pan-value">; nothing here changes audio
  // or project data. The graphic is aria-hidden and the real range input stays the control (keyboard, aria).
  const decorate = () => {
    for (const label of document.querySelectorAll('label.channel-pan:not([data-knob])')) {
      const input = label.querySelector('input[type=range]');
      const output = label.querySelector('output');
      if (!input) continue;
      label.dataset.knob = '';
      const { dial, sync } = createDial(input, { ends: true });
      label.append(dial);
      if (output) label.append(output); // readout sits under the knob; the visible "Pan" text stays on the label
      // tools.js sets pan programmatically and then rewrites the readout, so the readout is the change signal.
      if (output) new MutationObserver(sync).observe(output, { childList: true, characterData: true, subtree: true });
    }
  };
  // The strips are created while tools.js evaluates; decorate them as soon as they exist, then once more when it finishes.
  const watcher = new MutationObserver(decorate);
  watcher.observe(document.documentElement, { childList: true, subtree: true });
  decorate();
  bindKnobDrag(document.getElementById('tool-app'), 'input[id$="-pan"]', { resetValue: () => 0 });
  await import('./tools.js');
  decorate();
  watcher.disconnect();
}
