import { useCallback, useEffect, useRef, useState } from 'react';
import { boostVideoStart, tuneOpus } from './sdp.js';
import { createVideoWatchdog, orderCodecs } from './watchdog.js';

/** How long a dropped phone keeps its place before the UI says it's gone. */
const GRACE_MS = 15000;

/**
 * Connects the renderer to the local signaling server as the "desktop" role
 * and answers the phone's WebRTC offer. Exposes the incoming MediaStream,
 * the phone's reported state, live stats and a `control()` to drive the phone.
 */
export function useReceiver(info, onPcm) {
  const [phone, setPhone] = useState(null); // { name, os, ip }
  const [reconnecting, setReconnecting] = useState(false);
  const [phoneState, setPhoneState] = useState(null); // { mic, cam, facing, quality, voiceProcessing, hasVideo }
  const [stream, setStream] = useState(null);
  const [linkState, setLinkState] = useState('idle'); // idle | negotiating | live | lost
  const [stats, setStats] = useState(null);
  const [audioOn, setAudioOn] = useState(false);
  const pcmRef = useRef(onPcm);
  pcmRef.current = onPcm;
  const wsRef = useRef(null);
  const pcRef = useRef(null);
  const offerId = useRef(undefined);
  const pendingIce = useRef([]);
  const avoidH264 = useRef(false);
  const watch = useRef({ expected: false, screen: false });
  watch.current = { expected: !!phone && !reconnecting && !!phoneState?.hasVideo, screen: phoneState?.source === 'screen' };

  const send = useCallback((msg) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);

  /** `keepPicture` leaves the last frame up while a replacement connects. */
  const closePc = useCallback((keepPicture = false) => {
    const pc = pcRef.current;
    pcRef.current = null;
    pendingIce.current = [];
    if (pc) {
      try { pc.close(); } catch {}
    }
    setStats(null);
    if (!keepPicture) setStream(null);
  }, []);

  const onOffer = useCallback(
    async (sdp, id) => {
      closePc(true);
      const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
      const stale = () => pc !== pcRef.current;
      pcRef.current = pc;
      offerId.current = id;
      setLinkState('negotiating');

      pc.onicecandidate = (e) => {
        if (e.candidate && !stale()) send({ t: 'ice', id, candidate: e.candidate.toJSON() });
      };
      pc.ontrack = (e) => {
        if (stale()) return;
        // Ask Chromium to keep the jitter buffer as small as possible.
        try { e.receiver.jitterBufferTarget = 0; } catch {}
        try { e.receiver.playoutDelayHint = 0; } catch {}
        setStream(new MediaStream([e.track]));
      };
      pc.onconnectionstatechange = () => {
        if (stale()) return;
        const s = pc.connectionState;
        if (s === 'connected') setLinkState('live');
        else if (s === 'failed' || s === 'disconnected') setLinkState('lost');
      };

      await pc.setRemoteDescription({ type: 'offer', sdp });
      if (stale()) return;
      for (const c of pendingIce.current.splice(0)) await pc.addIceCandidate(c).catch(() => {});
      if (stale()) return;
      const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
      for (const t of pc.getTransceivers()) {
        if (codecs && t.receiver.track.kind === 'video') {
          try { t.setCodecPreferences(orderCodecs(codecs, { avoidH264: avoidH264.current })); } catch {}
        }
      }
      const answer = await pc.createAnswer();
      if (stale()) return;
      answer.sdp = tuneOpus(answer.sdp);
      await pc.setLocalDescription(answer);
      if (!stale()) send({ t: 'answer', id, sdp: boostVideoStart(answer.sdp) });
    },
    [closePc, send],
  );

  // Signaling socket (reconnects if the main process restarts the server).
  useEffect(() => {
    if (!info?.port || !info?.adminSecret) return;
    let stopped = false;
    let retry;
    let grace;

    const forgetPhone = () => {
      clearTimeout(grace);
      avoidH264.current = false;
      setReconnecting(false);
      setPhone(null);
      setPhoneState(null);
      setLinkState('idle');
      closePc();
    };
    const holdPhone = () => {
      clearTimeout(grace);
      setAudioOn(false);
      setReconnecting(true);
      grace = setTimeout(forgetPhone, GRACE_MS);
    };

    const connect = () => {
      const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', role: 'desktop', code: info.adminSecret }));
      ws.onmessage = async (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          pcmRef.current?.(ev.data);
          return;
        }
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        switch (msg.t) {
          case 'phone-joined':
            clearTimeout(grace);
            setReconnecting(false);
            setPhone(msg.device);
            break;
          case 'audio':
            setAudioOn(!!msg.on);
            break;
          case 'phone-left':
            setAudioOn(false);
            if (msg.reason === 'lost') holdPhone();
            else forgetPhone();
            break;
          case 'offer':
            // A failed offer leaves no picture, which the watchdog restarts.
            await onOffer(msg.sdp, msg.id).catch((err) => console.error('offer failed', err));
            break;
          case 'ice':
            if (!msg.candidate || (msg.id !== undefined && msg.id !== offerId.current)) return;
            if (pcRef.current?.remoteDescription) await pcRef.current.addIceCandidate(msg.candidate).catch(() => {});
            else pendingIce.current.push(msg.candidate);
            break;
          case 'state':
            setPhoneState({
              mic: !!msg.mic,
              cam: !!msg.cam,
              facing: msg.facing,
              quality: msg.quality,
              voiceProcessing: !!msg.voiceProcessing,
              hasVideo: !!msg.hasVideo,
              source: msg.source === 'screen' ? 'screen' : 'camera',
              videoError: typeof msg.videoError === 'string' ? msg.videoError : null,
              autoQuality: !!msg.autoQuality,
            });
            if (!msg.hasVideo) {
              setLinkState('idle');
              closePc();
            }
            break;
          case 'bye':
            setLinkState('idle');
            closePc();
            break;
        }
      };
      ws.onclose = () => {
        if (stopped) return;
        holdPhone();
        retry = setTimeout(connect, 1000);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(grace);
      wsRef.current?.close();
      closePc();
    };
  }, [info?.port, info?.adminSecret, onOffer, closePc]);

  // Stats and stall detection.
  const connected = !!phone;
  useEffect(() => {
    if (!connected) return;
    const watchdog = createVideoWatchdog();
    let prev = null;
    let busy = false;
    const t = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const pc = pcRef.current;
        const report = pc ? await pc.getStats().catch(() => null) : null;
        if (pc !== pcRef.current) return;
        const s = report ? readStats(report) : null;
        const live = pc?.connectionState === 'connected';

        const verdict = watchdog.check({
          ...watch.current,
          live,
          framesDecoded: s?.framesDecoded,
          framesReceived: s?.framesReceived,
          now: performance.now(),
        });
        if (verdict) {
          if (verdict.avoidH264) avoidH264.current = true;
          setLinkState('lost');
          send({ t: 'renegotiate' });
        }

        if (!live || !s) return;
        const now = performance.now();
        if (prev?.pc === pc) {
          const got = s.received - prev.received;
          const lost = Math.max(0, s.lost - prev.lost);
          s.kbps = Math.max(0, Math.round(((s.bytes - prev.bytes) * 8) / (now - prev.at)));
          if (got + lost > 0) s.lossPct = Math.round((lost / (got + lost)) * 1000) / 10;
        }
        prev = { pc, at: now, bytes: s.bytes, received: s.received, lost: s.lost };
        setStats(s);
      } finally {
        busy = false;
      }
    }, 1000);
    return () => clearInterval(t);
  }, [connected, send]);

  const control = useCallback((action, value) => send({ t: 'control', action, value }), [send]);
  const kick = useCallback(() => send({ t: 'kick' }), [send]);

  return { phone, reconnecting, phoneState, stream, linkState, audioOn, stats, control, kick };
}

function readStats(report) {
  const s = { rtt: null, kbps: null, width: null, height: null, fps: null, lossPct: null, relayed: false, codec: null, bytes: 0, lost: 0, received: 0, framesDecoded: 0, framesReceived: 0 };
  report.forEach((r) => {
    if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') {
      if (r.currentRoundTripTime != null) s.rtt = Math.round(r.currentRoundTripTime * 1000);
      s.relayed = report.get(r.remoteCandidateId)?.candidateType === 'relay';
    }
    if (r.type === 'inbound-rtp' && r.kind === 'video') {
      s.bytes += r.bytesReceived || 0;
      s.lost += r.packetsLost || 0;
      s.received += r.packetsReceived || 0;
      s.framesDecoded += r.framesDecoded || 0;
      s.framesReceived += r.framesReceived || 0;
      s.width = r.frameWidth ?? null;
      s.height = r.frameHeight ?? null;
      s.fps = r.framesPerSecond != null ? Math.round(r.framesPerSecond) : null;
      s.codec = report.get(r.codecId)?.mimeType?.replace('video/', '') ?? null;
    }
  });
  return s;
}
