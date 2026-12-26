// Observe the single existing transport, without duplicating controls or state.
// The document's scroll padding keeps keyboard-focused editor controls below it.
export function bindStickyTransport(panel) {
  const root = panel.ownerDocument.documentElement;
  const measure = () => root.style.setProperty('--tool-transport-offset', `${Math.ceil(panel.getBoundingClientRect().height) + 16}px`);
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  if (observer) observer.observe(panel);
  else window.addEventListener('resize', measure);
  measure();
  return () => {
    observer?.disconnect();
    window.removeEventListener('resize', measure);
    root.style.removeProperty('--tool-transport-offset');
  };
}
