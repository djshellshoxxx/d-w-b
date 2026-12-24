// Rules shared by the pages that keep a local recovery copy of their work.

// After these failures the transaction was rolled back and the page's token still matches the stored record, so a
// later save is safe. Everything else (another page saved, an invalid record, denied storage, an unknown error)
// stays terminal for the page.
const TRANSIENT = new Set(['quota-exceeded', 'storage-failed', 'storage-blocked']);
export const isTransientRecoveryError = error => TRANSIENT.has(error?.code);

// The rack dispatches 'dwb-flush' on an embedded page's window before the close-up goes away. `save` starts the
// pending automatic save and returns a promise that never rejects, or null when there is nothing to save by itself.
// The page's own beforeunload guard still decides whether unsaved work remains.
export function onFlushRequest(target, save) {
  target.addEventListener('dwb-flush', event => {
    const pending = save();
    if (pending) event.detail?.waitUntil?.(pending);
  });
}
