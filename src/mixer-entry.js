// Keep the existing Bridge-aware synth mixer and imported-media workspace isolated.
if (new URL(location.href).searchParams.get('media') === '1') {
  await import('./mixer-media.js');
} else {
  await import('./tools.js');
}
