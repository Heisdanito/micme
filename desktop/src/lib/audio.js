import { useCallback, useEffect, useRef, useState } from 'react';
import workletSource from './pcm-worklet.js?raw';

const VIRTUAL_RE = /cable input|vb-audio|voicemeeter|virtual|blackhole|loopback/i;
const SAMPLE_RATE = 48000;
const IDLE_HEALTH = { bufferMs: 0, targetMs: 0, underruns: 0, kbps: 0 };

export function isVirtualDevice(label = '') {
  return VIRTUAL_RE.test(label);
}

/** Lists audio outputs and keeps the list fresh when devices change. */
export function useOutputDevices() {
  const [devices, setDevices] = useState([]);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        if (!alive) return;
        setDevices(
          all
            .filter((d) => d.kind === 'audiooutput')
            .map((d) => ({ id: d.deviceId, label: d.label || (d.deviceId === 'default' ? 'System default' : 'Output device') })),
        );
      } catch {
        setDevices([]);
      }
    };
    load();
    navigator.mediaDevices.addEventListener('devicechange', load);
    return () => {
      alive = false;
      navigator.mediaDevices.removeEventListener('devicechange', load);
    };
  }, []);
  return devices;
}

/**
 * Plays the phone's raw PCM stream:
 *   PCM16 frames → AudioWorklet jitter buffer → gain (0–300%) → analyser
 *                                                          ↘ output device (e.g. CABLE Input) + optional monitor
 * `push(arrayBuffer)` feeds one binary frame from the socket.
 */
export function useAudioEngine(active, { outputId, gain, monitor }, devices) {
  const [epoch, setEpoch] = useState(0); // bumped to rebuild a wedged audio graph
  const [engine, setEngine] = useState(null); // { analyser, outStream }
  const [health, setHealth] = useState(IDLE_HEALTH);
  const parts = useRef(null);
  const bytes = useRef({ n: 0, at: performance.now() });

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: SAMPLE_RATE });
    const url = URL.createObjectURL(new Blob([workletSource], { type: 'application/javascript' }));
    let outEl;
    let monEl;

    ctx.audioWorklet
      .addModule(url)
      .then(() => {
        if (disposed) return;
        const player = new AudioWorkletNode(ctx, 'pcm-player', { numberOfInputs: 0, outputChannelCount: [1] });
        player.port.onmessage = (e) => setHealth((h) => ({ ...h, ...e.data }));
        const gainNode = ctx.createGain();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        const dest = ctx.createMediaStreamDestination();
        player.connect(gainNode);
        gainNode.connect(analyser);
        gainNode.connect(dest);

        outEl = new Audio();
        outEl.srcObject = dest.stream;
        monEl = new Audio();
        monEl.srcObject = dest.stream;

        parts.current = { ctx, player, gainNode, outEl, monEl };
        setEngine({ analyser, outStream: dest.stream });
        ctx.resume().catch(() => {});
      })
      .catch((err) => console.error('audio worklet failed', err));

    // Sleep, a driver reset or an unplugged device can stop the audio clock
    // without any error. Nudge it first, then rebuild.
    let lastTime = -1;
    let stalled = 0;
    const meter = setInterval(() => {
      if (parts.current) {
        stalled = ctx.currentTime > lastTime ? 0 : stalled + 1;
        lastTime = ctx.currentTime;
        if (stalled === 2) ctx.resume().catch(() => {});
        if (stalled >= 5) {
          stalled = 0;
          setEpoch((n) => n + 1);
        }
        if (outEl?.paused) outEl.play().catch(() => {});
      }
      const now = performance.now();
      const b = bytes.current;
      const kbps = Math.round((b.n * 8) / (now - b.at));
      bytes.current = { n: 0, at: now };
      setHealth((h) => ({ ...h, kbps }));
    }, 1000);

    return () => {
      disposed = true;
      clearInterval(meter);
      for (const el of [outEl, monEl]) {
        if (!el) continue;
        el.pause();
        el.srcObject = null;
      }
      ctx.close().catch(() => {});
      URL.revokeObjectURL(url);
      parts.current = null;
      setEngine(null);
      setHealth(IDLE_HEALTH);
    };
  }, [active, epoch]);

  // An unplugged output falls back to the default and is picked up again when it returns.
  const present = !devices.length || devices.some((d) => d.id === outputId);
  const sinkId = outputId && outputId !== 'default' && present ? outputId : '';
  const deviceKey = devices.map((d) => d.id).join();

  useEffect(() => {
    const p = parts.current;
    if (p) p.gainNode.gain.setTargetAtTime(gain, p.ctx.currentTime, 0.02);
  }, [gain, engine]);

  useEffect(() => {
    const p = parts.current;
    if (!p) return;
    p.outEl
      .setSinkId(sinkId)
      .catch(() => p.outEl.setSinkId('').catch(() => {}))
      .finally(() => p.outEl.play().catch(() => {}));
  }, [sinkId, deviceKey, engine]);

  useEffect(() => {
    const p = parts.current;
    if (!p) return;
    if (monitor && sinkId) p.monEl.play().catch(() => {});
    else p.monEl.pause();
  }, [monitor, sinkId, engine]);

  /** Feed one little-endian PCM16 frame. */
  const push = useCallback((buf) => {
    bytes.current.n += buf.byteLength;
    const p = parts.current;
    if (!p) return;
    const pcm = new Int16Array(buf);
    const f = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
    p.player.port.postMessage(f, [f.buffer]);
  }, []);

  return { engine, health, push };
}

/**
 * Records the incoming video (if any) plus processed audio to webm, written to
 * disk as it goes. When the phone's video reconnects mid-take the old track is
 * gone for good, so `follow()` carries on in a new file.
 */
export function useRecorder() {
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState(null);
  const active = useRef(null); // { recorder, video, audio, reveal }

  const begin = useCallback(async (videoStream, audioStream) => {
    const video = videoStream?.getVideoTracks()[0] || null;
    const audio = audioStream?.getAudioTracks()[0] || null;
    const tracks = [video, audio].filter(Boolean);
    if (!tracks.length) return;
    const candidates = video
      ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      : ['audio/webm;codecs=opus', 'audio/webm'];
    const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported(m));
    const recorder = new MediaRecorder(new MediaStream(tracks), { mimeType, videoBitsPerSecond: 6_000_000, audioBitsPerSecond: 160_000 });
    const take = { recorder, video, audio, reveal: true };
    active.current = take;
    setRecording(true);
    setError(null);

    const fail = (e) => {
      setError(e?.message || 'Recording failed');
      if (recorder.state !== 'inactive') recorder.stop();
    };
    const opened = window.micme.startRecording();
    let queue = opened.catch(fail);
    recorder.ondataavailable = (e) => {
      if (!e.data.size) return;
      queue = queue.then(async () => {
        const id = await opened;
        await window.micme.appendRecording(id, new Uint8Array(await e.data.arrayBuffer()));
      }).catch(fail);
    };
    recorder.onerror = (e) => fail(e.error);
    recorder.onstop = async () => {
      if (active.current === take) {
        active.current = null;
        setRecording(false);
      }
      await queue;
      const id = await opened.catch(() => null);
      if (id) await window.micme.stopRecording(id, take.reveal).catch(fail);
    };
    recorder.start(1000);
  }, []);

  const start = useCallback(
    (videoStream, audioStream) => {
      if (!active.current) begin(videoStream, audioStream).catch((e) => setError(e.message));
    },
    [begin],
  );

  const stop = useCallback(() => {
    const take = active.current;
    active.current = null;
    setRecording(false);
    if (take && take.recorder.state !== 'inactive') take.recorder.stop();
  }, []);

  const follow = useCallback(
    (videoStream, audioStream) => {
      const take = active.current;
      if (!take) return;
      const video = take.video ? videoStream?.getVideoTracks()[0] : null;
      const audio = audioStream?.getAudioTracks()[0];
      if (take.video && !video) return; // still down; keep recording sound
      // Compare tracks, not ids: a reconnecting phone reuses its track id.
      if ((!take.video || video === take.video) && audio === take.audio) return;
      take.reveal = false;
      active.current = null;
      if (take.recorder.state !== 'inactive') take.recorder.stop();
      begin(video ? videoStream : null, audioStream).catch((e) => {
        setRecording(false);
        setError(e.message);
      });
    },
    [begin],
  );

  return { recording, error, start, stop, follow };
}
