import { Camera } from 'expo-camera';
import { Platform } from 'react-native';
import {
  mediaDevices,
  MediaStream,
  MediaStreamTrack,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCSessionDescription,
} from 'react-native-webrtc';
import MicmeAudio, { later, type AudioState } from '../../modules/micme-audio';
import { isValidHost, type Pairing } from './pairing';
import { openFirstReachable, send, type SignalMessage } from './signaling';

export type Quality = 'auto' | 'low' | 'medium' | 'high';
export type Facing = 'front' | 'back';
export type Source = 'camera' | 'screen';

export const QUALITY: Record<Quality, { label: string; width: number; height: number; fps: number; kbps: number }> = {
  // Captures 1080p and lets WebRTC scale down when the link or phone can't keep up.
  auto: { label: 'Auto', width: 1920, height: 1080, fps: 30, kbps: 6000 },
  low: { label: '360p', width: 640, height: 360, fps: 24, kbps: 700 },
  medium: { label: '720p', width: 1280, height: 720, fps: 30, kbps: 2000 },
  high: { label: '1080p', width: 1920, height: 1080, fps: 30, kbps: 4500 },
};

export type Settings = {
  mic: boolean;
  cam: boolean;
  facing: Facing;
  quality: Quality;
  voiceProcessing: boolean;
};

/** Session = paired with the computer over the signaling socket. */
export type Status = 'connecting' | 'connected' | 'reconnecting' | 'error' | 'closed';
/** Video = WebRTC link for camera / screen (only while one of them is on). */
export type VideoStatus = 'off' | 'connecting' | 'live' | 'retrying';

export type SessionSnapshot = {
  status: Status;
  error?: string;
  host?: string;
  computer?: string;
  settings: Settings;
  source: Source;
  audio: AudioState | 'off';
  audioError?: string;
  level: number;
  video: VideoStatus;
  videoError?: string;
  link?: { base: string; token: string };
  previewUrl?: string;
  rttMs?: number;
  startedAt?: number;
};

type Listener = (s: SessionSnapshot) => void;
type FileOfferListener = (files: { id: string; name: string; size: number }[]) => void;

const MAX_RETRIES = 40;
const PING_MS = 3000;
const MAX_MISSED_PINGS = 3;
const VIDEO_SETUP_MS = 10000;
const DISCONNECT_GRACE_MS = 4000; // WebRTC often recovers from short drops by itself
const MAX_VIDEO_RETRY_MS = 15000;
const STATS_MS = 2000;
const FROZEN_SAMPLES = 3;

function deviceInfo() {
  const c: any = Platform.constants || {};
  const model = Platform.OS === 'android' ? [c.Brand, c.Model].filter(Boolean).join(' ') : c.systemName || 'iPhone';
  return { name: model || Platform.OS, os: `${Platform.OS} ${Platform.Version}` };
}

export class MicMeSession {
  static screenShareSupported = Platform.OS === 'android';

  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private videoTrack: MediaStreamTrack | null = null;
  private preview: MediaStream | null = null;
  private videoSender: any = null;
  private pendingIce: any[] = [];
  private remoteSet = false;
  private stopped = false;
  private retries = 0;
  private attempt = 0; // bumped by start/stop so stale connection attempts give up
  private cancelRetry: (() => void) | null = null;
  private cancelVideoRetry: (() => void) | null = null;
  private cancelCameraRetry: (() => void) | null = null;
  private videoRetries = 0;
  private negotiation = 0; // tags offer/answer/ICE so late replies are ignored
  private iceServers: { urls: string; username: string; credential: string }[] = [];
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private missedPings = 0;
  private videoOps: Promise<unknown> = Promise.resolve();
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private subs: { remove(): void }[] = [];
  private snap: SessionSnapshot;
  onFileOffer: FileOfferListener | null = null;

  constructor(private pairing: Pairing, settings: Settings, private listener: Listener) {
    this.snap = { status: 'connecting', settings: { ...settings }, source: 'camera', audio: 'off', level: 0, video: 'off', computer: pairing.name };
  }

  /** Camera and negotiation steps are async; running them one at a time avoids races. */
  private videoOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.videoOps.then(fn);
    this.videoOps = run.catch(() => {});
    return run;
  }

  get link() {
    return this.snap.link;
  }

  // ================= lifecycle =================

  async start() {
    this.stopped = false;
    this.retries = 0;
    this.videoRetries = 0;
    const attempt = ++this.attempt;
    this.clearSubs();
    const mic = await Camera.requestMicrophonePermissionsAsync().catch(() => null);
    if (attempt !== this.attempt) return;
    if (!mic?.granted) {
      this.update({ status: 'error', error: 'MicMe needs microphone access. Allow it in Settings › Apps › MicMe › Permissions.' });
      return;
    }
    MicmeAudio?.setForeground(true);
    if (MicmeAudio) {
      this.subs.push(
        MicmeAudio.addListener('onState', ({ state, message }) => {
          this.update({ audio: state, audioError: message || undefined });
          if (state === 'streaming' && !this.snap.startedAt) this.update({ startedAt: Date.now() });
        }),
        MicmeAudio.addListener('onLevel', ({ level }) => this.update({ level })),
      );
    }
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.attempt += 1;
    this.cancelRetry?.();
    this.cancelCameraRetry?.();
    send(this.ws, { t: 'bye' });
    MicmeAudio?.stop();
    MicmeAudio?.setForeground(false);
    this.clearSubs();
    this.teardownLink();
    this.stopVideoTrack();
    this.update({ status: 'closed', audio: 'off', video: 'off', previewUrl: undefined, source: 'camera', link: undefined, level: 0 });
  }

  private clearSubs() {
    for (const s of this.subs) s.remove();
    this.subs = [];
  }

  // ================= controls =================

  async setMic(on: boolean) {
    MicmeAudio?.setMuted(!on);
    this.patchSettings({ mic: on });
  }

  async setVoiceProcessing(on: boolean) {
    MicmeAudio?.setVoiceProcessing(on);
    this.patchSettings({ voiceProcessing: on });
  }

  async setCam(on: boolean) {
    if (this.snap.source === 'screen') return;
    this.cancelCameraRetry?.();
    this.patchSettings({ cam: on });
    await this.videoOp(async () => {
      if (on) {
        if (!(await this.openCamera())) return;
        await this.syncVideoLink();
      } else {
        this.stopVideoTrack();
        this.closePc();
        this.update({ video: 'off', videoError: undefined });
      }
    });
    this.sendState();
  }

  async flip() {
    this.patchSettings({ facing: this.snap.settings.facing === 'front' ? 'back' : 'front' });
    await this.reconfigureCamera();
  }

  async setQuality(quality: Quality) {
    this.patchSettings({ quality });
    await this.reconfigureCamera();
    this.applyBitrate();
  }

  /** Changes lens or resolution in place, reopening the camera only if that fails. */
  private reconfigureCamera() {
    return this.videoOp(async () => {
      const track = this.videoTrack;
      if (!track || this.snap.source !== 'camera') return;
      try {
        await track.applyConstraints(this.cameraConstraints());
      } catch {
        if (await this.openCamera()) await this.syncVideoLink();
      }
    });
  }

  /** Switches the video between camera and phone screen (Android only). */
  async setSource(source: Source) {
    if (source === this.snap.source) return;
    if (source === 'screen') {
      if (!MicMeSession.screenShareSupported) return;
      const stream = await mediaDevices.getDisplayMedia({ video: true } as any);
      const track = stream.getVideoTracks()[0];
      if (!track) return;
      await this.videoOp(async () => {
        this.cancelCameraRetry?.();
        this.stopVideoTrack();
        this.videoTrack = track;
        (track as any).addEventListener?.('ended', () => {
          if (this.videoTrack === track) this.setSource('camera').catch(() => {});
        });
        this.update({ source: 'screen', previewUrl: undefined, videoError: undefined });
        await this.syncVideoLink();
      });
    } else {
      await this.videoOp(async () => {
        this.stopVideoTrack();
        this.update({ source: 'camera' });
        if (this.snap.settings.cam) await this.openCamera();
        await this.syncVideoLink();
      });
    }
    this.sendState();
  }

  // ================= media =================

  private stopVideoTrack() {
    this.videoTrack?.stop();
    this.videoTrack = null;
    this.preview?.release?.(false);
    this.preview = null;
    this.update({ previewUrl: undefined });
  }

  private cameraConstraints(): any {
    const { quality, facing } = this.snap.settings;
    const q = QUALITY[quality] ?? QUALITY.auto;
    return { facingMode: facing === 'front' ? 'user' : 'environment', width: q.width, height: q.height, frameRate: q.fps };
  }

  /**
   * Opens the camera. If it's busy, keeps trying in the background; if access
   * was refused, turns the camera off. Resolves to whether it is open.
   */
  private async openCamera(tries = 0): Promise<boolean> {
    this.cancelCameraRetry?.();
    // Android gives a camera to one user at a time, so let go of the old one first.
    this.stopVideoTrack();
    try {
      const stream = await mediaDevices.getUserMedia({ audio: false, video: this.cameraConstraints() });
      const track = stream.getVideoTracks()[0];
      if (this.stopped || !this.snap.settings.cam) {
        track?.stop();
        stream.release();
        return false;
      }
      this.videoTrack = track;
      this.preview = stream;
      (track as any).addEventListener('ended', () => {
        if (this.videoTrack === track) this.retryCamera('Another app is using the camera.', 0);
      });
      MicmeAudio?.setForeground(true); // again, now that camera access is granted
      this.update({ previewUrl: stream.toURL(), videoError: undefined });
      return true;
    } catch (e: any) {
      if (/NotAllowed|Security|Permission/i.test(`${e?.name} ${e?.message}`)) {
        this.update({ videoError: 'MicMe needs camera access. Allow it in Settings › Apps › MicMe › Permissions.' });
        this.patchSettings({ cam: false });
      } else {
        this.retryCamera('The camera is busy. Trying again…', tries);
      }
      return false;
    }
  }

  private retryCamera(reason: string, tries: number) {
    this.update({ videoError: reason });
    this.sendState();
    this.cancelCameraRetry?.();
    this.cancelCameraRetry = later(
      () => {
        if (this.stopped || !this.snap.settings.cam || this.snap.source !== 'camera') return;
        this.videoOp(async () => {
          if (await this.openCamera(tries + 1)) {
            await this.syncVideoLink();
            this.sendState();
          }
        }).catch(() => {});
      },
      Math.min(10000, 1500 * (tries + 1)),
    );
  }

  private applyBitrate() {
    const sender = this.videoSender;
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) return;
      const screen = this.snap.source === 'screen';
      const q = QUALITY[this.snap.settings.quality] ?? QUALITY.auto;
      params.encodings[0].maxBitrate = (screen ? 4000 : q.kbps) * 1000;
      params.encodings[0].maxFramerate = screen ? 30 : q.fps;
      // On a weak link: keep text sharp for the screen, keep motion smooth for the camera.
      params.degradationPreference = screen ? 'maintain-resolution' : this.snap.settings.quality === 'auto' ? 'balanced' : 'maintain-framerate';
      sender.setParameters(params).catch(() => {});
    } catch {}
  }

  // ================= signaling =================

  private async connect() {
    const attempt = this.attempt;
    this.update({ status: this.retries ? 'reconnecting' : 'connecting', error: undefined });
    try {
      const { ws, host } = await openFirstReachable(this.pairing);
      if (this.stopped || attempt !== this.attempt) {
        ws.close();
        return;
      }
      this.ws = ws;
      this.update({ host });
      ws.onmessage = (ev) => this.onSignal(ev.data).catch(() => {});
      ws.onclose = () => this.linkLost('Lost connection to the computer.');
      ws.onerror = () => {};
      send(ws, { t: 'hello', role: 'phone', code: this.pairing.code, device: deviceInfo() });
    } catch (e: any) {
      if (attempt === this.attempt) this.linkLost(e?.message || String(e));
    }
  }

  private async onSignal(raw: any) {
    this.missedPings = 0;
    let msg: SignalMessage;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    switch (msg.t) {
      case 'welcome': {
        this.retries = 0;
        this.learnHosts(msg.hosts);
        // Older desktop versions send neither of these.
        if (msg.heartbeat) this.startPings();
        this.iceServers = msg.turn
          ? [{ urls: `turn:${this.snap.host}:${this.pairing.port}?transport=tcp`, username: msg.turn.username, credential: msg.turn.credential }]
          : [];
        const base = `http://${this.snap.host}:${this.pairing.port}`;
        this.update({
          status: 'connected',
          computer: msg.name || this.pairing.name,
          link: msg.token ? { base, token: msg.token } : undefined,
        });
        if (msg.token && MicmeAudio) {
          MicmeAudio.start(`ws://${this.snap.host}:${this.pairing.port}/audio?token=${msg.token}`, this.snap.settings.voiceProcessing);
          MicmeAudio.setMuted(!this.snap.settings.mic);
        } else if (!MicmeAudio) {
          this.update({ audio: 'error', audioError: 'Audio streaming is only available on Android for now.' });
        }
        this.sendState();
        await this.videoOp(async () => {
          await this.ensureCamera();
          await this.syncVideoLink(true);
        });
        this.sendState();
        break;
      }
      case 'error':
        this.stopped = true;
        this.cancelCameraRetry?.();
        MicmeAudio?.stop();
        MicmeAudio?.setForeground(false);
        this.stopVideoTrack();
        this.teardownLink();
        this.update({ status: 'error', error: msg.reason || 'Rejected by the computer.' });
        break;
      case 'answer':
        if (!this.pc || this.isStale(msg)) return;
        await this.pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: msg.sdp }));
        this.remoteSet = true;
        for (const c of this.pendingIce.splice(0)) await this.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
        break;
      case 'ice':
        if (!msg.candidate || this.isStale(msg)) return;
        if (this.pc && this.remoteSet) await this.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
        else this.pendingIce.push(msg.candidate);
        break;
      case 'control':
        await this.onControl(msg.action, msg.value).catch(() => {});
        break;
      case 'file-offer':
        if (Array.isArray(msg.files)) this.onFileOffer?.(msg.files);
        break;
      case 'renegotiate':
        await this.videoOp(async () => {
          await this.ensureCamera();
          await this.syncVideoLink(true);
        });
        this.sendState();
        break;
      case 'hosts':
        this.learnHosts(msg.hosts);
        break;
    }
  }

  /** Older desktop versions don't echo the negotiation id. */
  private isStale(msg: SignalMessage) {
    return msg.id !== undefined && msg.id !== this.negotiation;
  }

  /** Remembers new addresses of the computer, so we can come back over another link. */
  private learnHosts(hosts: unknown) {
    if (!Array.isArray(hosts)) return;
    const fresh = hosts.filter((h): h is string => typeof h === 'string' && isValidHost(h) && !this.pairing.hosts.includes(h));
    if (fresh.length) this.pairing = { ...this.pairing, hosts: [...fresh, ...this.pairing.hosts].slice(0, 12) };
  }

  /** Notices a dead link (Wi-Fi gone, cable pulled) long before TCP would. */
  private startPings() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.missedPings = 0;
    this.pingTimer = setInterval(() => {
      if (this.missedPings >= MAX_MISSED_PINGS) {
        this.linkLost('The connection to the computer dropped.');
        return;
      }
      this.missedPings += 1;
      send(this.ws, { t: 'ping' });
    }, PING_MS);
  }

  private async ensureCamera() {
    if (!this.snap.settings.cam || this.snap.source !== 'camera') return;
    if (!this.videoTrack || this.videoTrack.readyState === 'ended') await this.openCamera();
  }

  private async onControl(action: string, value: any) {
    if (action === 'mic') await this.setMic(!!value);
    else if (action === 'cam') await this.setCam(!!value);
    else if (action === 'flip') await this.flip();
    else if (action === 'quality' && value in QUALITY) await this.setQuality(value);
    else if (action === 'voice') await this.setVoiceProcessing(!!value);
    else if (action === 'source' && (value === 'camera' || value === 'screen')) await this.setSource(value);
  }

  // ================= video link (WebRTC) =================

  /** Opens the WebRTC link when there is something to show, closes it otherwise. */
  private async syncVideoLink(force = false) {
    if (!this.ws || this.snap.status !== 'connected') return;
    if (!this.videoTrack) {
      this.closePc();
      this.update({ video: 'off' });
      return;
    }
    if (this.pc && !force) {
      await this.videoSender?.replaceTrack(this.videoTrack);
      this.applyBitrate();
      return;
    }
    await this.negotiate();
  }

  private async negotiate() {
    this.closePc();
    if (!this.videoTrack) return;
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers, // only used when no direct path works, e.g. plain USB
      bundlePolicy: 'max-bundle',
      continualGatheringPolicy: 'gather_continually', // follow network changes
    } as any);
    const id = ++this.negotiation;
    this.pc = pc;
    this.remoteSet = false;
    this.pendingIce = [];
    this.update({ video: 'connecting' });

    const stream = new MediaStream();
    this.videoSender = pc.addTransceiver(this.videoTrack, { direction: 'sendonly', streams: [stream] }).sender;

    (pc as any).addEventListener('icecandidate', (e: any) => {
      if (e.candidate && pc === this.pc) send(this.ws, { t: 'ice', id, candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate });
    });
    (pc as any).addEventListener('connectionstatechange', () => {
      if (pc !== this.pc) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        this.cancelVideoRetry?.();
        this.videoRetries = 0;
        this.update({ video: 'live' });
        this.applyBitrate();
        this.startStats();
      } else if (st === 'failed') {
        this.retryVideo(pc, 500);
      } else if (st === 'disconnected') {
        this.retryVideo(pc, DISCONNECT_GRACE_MS);
      }
    });
    this.retryVideo(pc, VIDEO_SETUP_MS, 'connecting');

    const offer = await pc.createOffer({});
    if (pc !== this.pc) return;
    await pc.setLocalDescription(offer);
    if (pc === this.pc) send(this.ws, { t: 'offer', id, sdp: offer.sdp });
  }

  /** Renegotiates after a delay unless `pc` connects first. Audio is never touched. */
  private retryVideo(pc: RTCPeerConnection, delay: number, video: VideoStatus = 'retrying') {
    this.update({ video });
    this.cancelVideoRetry?.();
    this.cancelVideoRetry = later(
      () => {
        if (this.stopped || this.pc !== pc || pc.connectionState === 'connected') return;
        this.videoRetries += 1;
        this.videoOp(() => this.syncVideoLink(true)).catch(() => {});
      },
      Math.min(MAX_VIDEO_RETRY_MS, delay * 2 ** Math.min(this.videoRetries, 5)),
    );
  }

  private sendState() {
    const s = this.snap.settings;
    send(this.ws, { t: 'state', ...s, source: this.snap.source, hasVideo: !!this.videoTrack, videoError: this.snap.videoError, autoQuality: true });
  }

  private startStats() {
    if (this.statsTimer) clearInterval(this.statsTimer);
    let lastFrames = -1;
    let frozen = 0;
    this.statsTimer = setInterval(async () => {
      const pc = this.pc;
      if (!pc) return;
      try {
        const report: any = await pc.getStats();
        if (pc !== this.pc) return;
        let rtt: number | undefined;
        let frames: number | undefined;
        report.forEach((r: any) => {
          if (r.type === 'candidate-pair' && r.nominated && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime * 1000;
          if (r.type === 'media-source' && r.kind === 'video' && typeof r.frames === 'number') frames = r.frames;
        });
        // The camera can go quiet without an error, e.g. after being in the background.
        if (this.snap.source === 'camera' && frames !== undefined) {
          frozen = frames === lastFrames ? frozen + 1 : 0;
          lastFrames = frames;
          if (frozen >= FROZEN_SAMPLES) {
            frozen = 0;
            await this.videoOp(async () => {
              if (await this.openCamera()) await this.syncVideoLink();
            });
          }
        }
        this.update({ rttMs: rtt != null ? Math.round(rtt) : undefined });
      } catch {}
    }, STATS_MS);
  }

  // ================= teardown / retry =================

  private linkLost(reason: string) {
    if (this.stopped) return;
    MicmeAudio?.stop();
    this.teardownLink();
    this.retries += 1;
    if (this.retries > MAX_RETRIES) {
      this.cancelCameraRetry?.();
      this.stopVideoTrack();
      MicmeAudio?.setForeground(false);
      this.update({ status: 'error', error: reason });
      return;
    }
    this.update({ status: 'reconnecting', error: reason, audio: 'off', video: 'off' });
    const delay = Math.min(4000, 500 * this.retries);
    this.cancelRetry?.();
    this.cancelRetry = later(() => {
      if (!this.stopped) this.connect();
    }, delay);
  }

  private closePc() {
    this.cancelVideoRetry?.();
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = null;
    if (this.pc) {
      try {
        this.pc.close();
      } catch {}
    }
    this.pc = null;
    this.videoSender = null;
  }

  private teardownLink() {
    this.closePc();
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.ws) {
      this.ws.onmessage = this.ws.onclose = this.ws.onerror = null;
      try {
        this.ws.close();
      } catch {}
    }
    this.ws = null;
  }

  private patchSettings(p: Partial<Settings>) {
    this.update({ settings: { ...this.snap.settings, ...p } });
    this.sendState();
  }

  private update(p: Partial<SessionSnapshot>) {
    this.snap = { ...this.snap, ...p };
    this.listener(this.snap);
  }
}
