// Bound device/autoplay startup; resume() can remain pending indefinitely.
export async function resumePreviewContext(context, timeoutMs = 3000) {
  if (context.state === 'running') return;
  let timer;
  try {
    await Promise.race([
      context.resume(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Audio preview could not start. Check the audio device and press Play again.')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (context.state !== 'running') throw new Error('Audio preview is interrupted. Press Play again when the device is available.');
}
