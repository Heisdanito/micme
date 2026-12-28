const LIVE_STALL_MS = 4000;
const SETUP_STALL_MS = 9000;
const MAX_WAIT_MS = 30000;
const HEALTHY_MS = 10000;

/**
 * Decides when the video needs a fresh start. WebRTC can report "connected"
 * while no picture arrives (a wedged encoder, a lost offer, a camera another
 * app took), so this follows decoded frames rather than connection state.
 *
 * Call `check()` about once a second. It returns null, or
 * { restart: true, avoidH264 } when the phone should renegotiate.
 */
export function createVideoWatchdog() {
  let lastProgress = null;
  let healthySince = null;
  let decoded = 0;
  let received = 0;
  let attempts = 0;
  let decodeFailures = 0;

  const reset = () => {
    lastProgress = null;
    healthySince = null;
    decoded = 0;
    received = 0;
    attempts = 0;
    decodeFailures = 0;
  };

  function check({ expected, live, screen, framesDecoded = 0, framesReceived = 0, now }) {
    if (!expected) {
      reset();
      return null;
    }
    if (lastProgress === null) lastProgress = now;

    const progressed = framesDecoded > decoded;
    // A still phone screen sends no frames; that is only a stall if frames
    // arrive and none of them can be shown.
    const idleScreen = screen && live && framesDecoded > 0 && framesReceived <= received;
    decoded = framesDecoded; // drops back to 0 on a new connection
    received = framesReceived;

    if (progressed || idleScreen) {
      lastProgress = now;
      if (healthySince === null) healthySince = now;
      if (now - healthySince >= HEALTHY_MS) {
        attempts = 0;
        decodeFailures = 0;
      }
      return null;
    }
    const base = live ? LIVE_STALL_MS : SETUP_STALL_MS;
    if (now - lastProgress < Math.min(MAX_WAIT_MS, base * 2 ** attempts)) return null;

    healthySince = null;
    lastProgress = now;
    attempts += 1;
    // Frames arrive but never decode: the phone's H.264 encoder is suspect.
    if (live && framesReceived > 0 && framesDecoded === 0) decodeFailures += 1;
    return { restart: true, avoidH264: decodeFailures >= 1 };
  }

  return { check, reset };
}

/**
 * Codec order for the answer. H.264 first: nearly every phone encodes it in
 * hardware, which keeps 1080p smooth and the phone cool.
 */
export function orderCodecs(codecs, { avoidH264 = false } = {}) {
  const rank = (c) => {
    const m = c.mimeType.toLowerCase();
    if (m === 'video/h264') return avoidH264 ? 2 : 0;
    if (m === 'video/vp8') return 1;
    return 3;
  };
  return codecs
    .map((c, i) => [c, i])
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1])
    .map(([c]) => c);
}
