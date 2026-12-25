// Microphone capture helper: getUserMedia on an explicit user gesture only.
// Nothing is requested when the adapter is created; `arm()` must be called from
// a click/tap handler. Status values: idle | arming | live | denied | unsupported
// | error. The stream is opened with processing disabled (music capture). MIT.
import { safeDisconnect } from '../util.js';

const CONSTRAINTS = Object.freeze({
  audio: Object.freeze({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }),
  video: false,
});

/**
 * @param {BaseAudioContext} context
 * @param {{mediaDevices?: {getUserMedia?: Function}, destinationNode: AudioNode, onStatus?: (status:string, detail?:string)=>void}} options
 */
export function createMicCapture(context, { mediaDevices, destinationNode, onStatus }) {
  let status = 'idle';
  let stream = null;
  let source = null;
  let epoch = 0;
  const set = (next, detail) => {
    status = next;
    try { onStatus?.(next, detail); } catch { /* A host callback must not break capture. */ }
  };
  const stopStream = () => {
    if (source) { safeDisconnect(source); source = null; }
    if (stream) {
      for (const track of stream.getTracks?.() ?? []) { try { track.stop(); } catch { /* Already stopped. */ } }
      stream = null;
    }
  };
  return {
    get status() { return status; },
    /** Ask for the microphone. Call from a user-gesture handler. Resolves to the final status. */
    async arm() {
      if (status === 'live' || status === 'arming') return status;
      if (typeof mediaDevices?.getUserMedia !== 'function') { set('unsupported', 'Microphone capture is unavailable here.'); return status; }
      const mine = ++epoch;
      set('arming');
      try {
        if (context.state === 'suspended' && typeof context.resume === 'function') await context.resume();
        const media = await mediaDevices.getUserMedia(CONSTRAINTS);
        if (mine !== epoch) { for (const track of media.getTracks?.() ?? []) track.stop?.(); return status; }
        stream = media;
        source = context.createMediaStreamSource(media);
        source.connect(destinationNode);
        // A device that goes away (unplugged, revoked) ends its tracks: say so instead of staying "live" on silence.
        for (const track of media.getAudioTracks?.() ?? []) {
          track.addEventListener?.('ended', () => {
            if (mine !== epoch || stream !== media) return;
            epoch++;
            stopStream();
            set('error', 'The input device was disconnected.');
          }, { once: true });
        }
        set('live');
      } catch (error) {
        if (mine !== epoch) return status;
        const name = error?.name ?? '';
        set(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'error', String(error?.message ?? error).slice(0, 200));
      }
      return status;
    },
    /** Stop the stream and return to idle. */
    release() {
      epoch++;
      stopStream();
      if (status !== 'idle') set('idle');
    },
    dispose() {
      epoch++;
      stopStream();
      status = 'idle';
    },
  };
}
