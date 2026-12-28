// Plays raw PCM pushed from the main thread through an adaptive jitter buffer.
//
//  - The target delay grows after a dropout and shrinks again on a calm link.
//  - Phone and PC clocks never match exactly, so playback speed is nudged by a
//    fraction of a percent to hold the target instead of clicking now and then.
//  - Dropouts fade out/in and big backlogs are skipped with a short crossfade.
const MS = 48; // samples per millisecond @ 48 kHz
const MIN_TARGET = 40 * MS;
const START_TARGET = 60 * MS;
const MAX_TARGET = 180 * MS;
const GROW = 20 * MS;
const SHRINK = 5 * MS;
const CALM_SECONDS = 15; // no dropouts for this long → try a smaller delay
const SKIP_OVER = 150 * MS; // backlog past the target that is skipped at once
const FADE = 5 * MS;
const RING = 65536; // power of two, ~1.36 s
const MASK = RING - 1;

class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new Float32Array(RING);
    this.write = 0; // absolute sample positions; masked on access
    this.read = 0; // fractional
    this.playing = false;
    this.target = START_TARGET;
    this.level = START_TARGET; // smoothed fill level
    this.fadeIn = 0;
    this.tail = 0;
    this.last = 0;
    this.skipFrom = -1; // old read position while crossfading
    this.skipLeft = 0;
    this.underruns = 0;
    this.lastTrouble = 0;
    this.lastReport = 0;
    this.port.onmessage = (e) => {
      if (e.data instanceof Float32Array) this.push(e.data);
    };
  }

  push(f) {
    for (let i = 0; i < f.length; i++) this.ring[(this.write + i) & MASK] = f[i];
    this.write += f.length;
    const extra = this.write - this.read - (this.target + SKIP_OVER);
    if (extra <= 0) return;
    // Mid-crossfade: wait for it to finish, the next frame triggers the skip.
    if (this.skipLeft > 0 && this.skipLeft < FADE) return;
    const to = this.write - this.target;
    // Crossfade only when the old audio is still intact in the ring.
    const intact = this.write - this.read < RING - FADE * 2;
    if (this.playing && intact) {
      // A burst moves the landing point several times before the fade starts.
      if (this.skipLeft === 0) this.skipFrom = this.read;
      this.skipLeft = FADE;
    } else {
      this.skipLeft = 0;
    }
    this.read = to;
    this.level = this.target;
  }

  /** Cubic (Hermite) interpolation, transparent for speech at these tiny ratios. */
  sample(pos) {
    const i = Math.floor(pos);
    const t = pos - i;
    const b = this.ring[i & MASK];
    if (t === 0) return b;
    const a = this.ring[(i - 1) & MASK];
    const c = this.ring[(i + 1) & MASK];
    const d = this.ring[(i + 2) & MASK];
    const c1 = 0.5 * (c - a);
    const c2 = a - 2.5 * b + 2 * c - 0.5 * d;
    const c3 = 0.5 * (d - a) + 1.5 * (b - c);
    return ((c3 * t + c2) * t + c1) * t + b;
  }

  speed() {
    const err = this.level - this.target;
    if (Math.abs(err) < 8 * MS) return 1;
    const limit = Math.abs(err) > 50 * MS ? 0.015 : 0.004;
    return 1 + Math.max(-limit, Math.min(limit, (err / this.target) * 0.02));
  }

  process(_inputs, outputs) {
    const out = outputs[0][0];
    if (!out) return true;

    if (!this.playing && this.write - this.read >= this.target) {
      this.playing = true;
      this.fadeIn = FADE;
      this.tail = this.last;
      this.level = this.write - this.read;
      this.lastTrouble = currentTime;
    }

    let i = 0;
    if (this.playing) {
      this.level += (this.write - this.read - this.level) * 0.01;
      const step = this.speed();
      for (; i < out.length; i++) {
        if (this.write - this.read < 3) {
          this.playing = false;
          this.skipLeft = 0;
          this.underruns++;
          this.target = Math.min(MAX_TARGET, this.target + GROW);
          this.lastTrouble = currentTime;
          break;
        }
        let v = this.sample(this.read);
        this.read += step;
        if (this.skipLeft > 0) {
          const k = this.skipLeft / FADE;
          v = v * (1 - k) + this.sample(this.skipFrom) * k;
          this.skipFrom += step;
          this.skipLeft--;
        }
        if (this.fadeIn > 0) {
          // Blend from the tail of the last dropout, which may still be decaying.
          const k = this.fadeIn-- / FADE;
          this.tail *= 0.97;
          v = v * (1 - k) + this.tail * k;
        }
        out[i] = v;
        this.last = v;
      }
      if (currentTime - this.lastTrouble > CALM_SECONDS) {
        this.lastTrouble = currentTime;
        this.target = Math.max(MIN_TARGET, this.target - SHRINK);
      }
    }
    // Out of audio: let the last sample decay instead of cutting to zero.
    for (; i < out.length; i++) {
      this.last = Math.abs(this.last) < 1e-5 ? 0 : this.last * 0.97;
      out[i] = this.last;
    }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);

    if (currentTime - this.lastReport > 0.5) {
      this.lastReport = currentTime;
      this.port.postMessage({
        bufferMs: Math.round(Math.max(0, this.write - this.read) / MS),
        targetMs: Math.round(this.target / MS),
        underruns: this.underruns,
      });
    }
    return true;
  }
}

registerProcessor('pcm-player', PcmPlayer);
