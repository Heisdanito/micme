const crypto = require('node:crypto');
const dgram = require('node:dgram');

/**
 * Minimal TURN-over-TCP relay (RFC 5766 subset), so camera/screen video works
 * wherever the signaling port works: plain USB (`adb reverse` is TCP only) and
 * networks or firewalls that drop WebRTC's UDP.
 *
 *   phone ══ TCP :8787 ══▶ relay ══ UDP 127.0.0.1 ══▶ WebRTC in the renderer
 *
 * It only ever relays to this computer's loopback address, and only for the
 * phone that holds the current session token, so it can't be used as a proxy.
 * WebRTC prefers direct paths, so the relay is used only when they fail.
 */
const MAGIC = 0x2112a442;
const REALM = 'micme';
const RELAY_HOST = '127.0.0.1';
const LIFETIME_S = 600;
const MAX_FRAME = 64 * 1024;
const MAX_TCP_BACKLOG = 1024 * 1024;

const M = { ALLOCATE: 0x003, REFRESH: 0x004, SEND: 0x006, PERMIT: 0x008, BIND: 0x009, BINDING: 0x001 };
const A = {
  USERNAME: 0x0006,
  INTEGRITY: 0x0008,
  ERROR: 0x0009,
  CHANNEL: 0x000c,
  LIFETIME: 0x000d,
  PEER: 0x0012,
  DATA: 0x0013,
  REALM: 0x0014,
  NONCE: 0x0015,
  RELAYED: 0x0016,
  TRANSPORT: 0x0019,
  MAPPED: 0x0020,
};
const DATA_INDICATION = 0x017;
const SUCCESS = 0x100;
const ERROR = 0x110;

const pad4 = (n) => (n + 3) & ~3;

function attr(type, value) {
  const b = Buffer.alloc(4 + pad4(value.length));
  b.writeUInt16BE(type, 0);
  b.writeUInt16BE(value.length, 2);
  value.copy(b, 4);
  return b;
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

/** IPv4 only: both ends of the relay are loopback. */
function xorAddress(ip, port) {
  const b = Buffer.alloc(8);
  b[1] = 1;
  b.writeUInt16BE(port ^ (MAGIC >>> 16), 2);
  const n = ip.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
  b.writeUInt32BE((n ^ MAGIC) >>> 0, 4);
  return b;
}

function readXorAddress(b) {
  if (!b || b.length < 8 || b[1] !== 1) return null;
  const n = (b.readUInt32BE(4) ^ MAGIC) >>> 0;
  return { port: b.readUInt16BE(2) ^ (MAGIC >>> 16), ip: [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.') };
}

function encode(type, txid, attrs, key) {
  const body = Buffer.concat(attrs);
  const head = Buffer.alloc(20);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(body.length + (key ? 24 : 0), 2);
  head.writeUInt32BE(MAGIC, 4);
  txid.copy(head, 8);
  if (!key) return Buffer.concat([head, body]);
  const mac = crypto.createHmac('sha1', key).update(head).update(body).digest();
  return Buffer.concat([head, body, attr(A.INTEGRITY, mac)]);
}

function decode(buf) {
  const attrs = new Map();
  let macAt = -1;
  let o = 20;
  while (o + 4 <= buf.length) {
    const type = buf.readUInt16BE(o);
    const len = buf.readUInt16BE(o + 2);
    if (o + 4 + len > buf.length) return null;
    if (type === A.INTEGRITY && macAt < 0) macAt = o;
    if (!attrs.has(type)) attrs.set(type, buf.subarray(o + 4, o + 4 + len));
    o += 4 + pad4(len);
  }
  return { type: buf.readUInt16BE(0), txid: buf.subarray(8, 20), attrs, macAt, raw: buf };
}

const keyFor = (username, credential) => crypto.createHash('md5').update(`${username}:${REALM}:${credential}`).digest();

function validMac(msg, key) {
  const mac = msg.attrs.get(A.INTEGRITY);
  if (!mac || mac.length !== 20) return false;
  const signed = Buffer.from(msg.raw.subarray(0, msg.macAt));
  signed.writeUInt16BE(msg.macAt - 20 + 24, 2);
  return crypto.timingSafeEqual(crypto.createHmac('sha1', key).update(signed).digest(), mac);
}

/** True when the first byte of a connection is TURN/STUN rather than HTTP. */
const looksLikeTurn = (firstByte) => firstByte < 0x20;

/** @param getCredential returns { username, credential } of the paired phone, or null */
function createTurnRelay({ getCredential, idleMs = 30_000 }) {
  const clients = new Set();

  function handle(sock) {
    const nonce = crypto.randomBytes(12).toString('hex');
    const permitted = new Set(); // peer IPs; only loopback is ever added
    const byChannel = new Map(); // channel -> port
    const byPort = new Map(); // port -> channel
    let pending = Buffer.alloc(0);
    let udp = null;
    let allocating = false;
    let expiry = null;
    let key = null;

    clients.add(sock);
    sock.setNoDelay(true);
    // Connections without a relay (strangers, half-sent requests) don't get to linger.
    sock.setTimeout(idleMs, () => !udp && sock.destroy());

    const release = () => {
      clearTimeout(expiry);
      expiry = null;
      const u = udp;
      udp = null;
      allocating = false;
      try {
        u?.close();
      } catch {}
      byChannel.clear();
      byPort.clear();
      permitted.clear();
    };
    const drop = () => {
      release();
      clients.delete(sock);
      sock.destroy();
    };
    const write = (b) => {
      if (!sock.destroyed) sock.write(b);
    };
    const reply = (msg, attrs = []) => write(encode(msg.type | SUCCESS, msg.txid, attrs, key));
    const refuse = (msg, code, text, extra = []) => {
      const v = Buffer.concat([Buffer.from([0, 0, Math.floor(code / 100), code % 100]), Buffer.from(text)]);
      write(encode(msg.type | ERROR, msg.txid, [attr(A.ERROR, v), ...extra]));
    };
    const challenge = (msg, code, text) => refuse(msg, code, text, [attr(A.REALM, Buffer.from(REALM)), attr(A.NONCE, Buffer.from(nonce))]);

    const extend = (seconds) => {
      clearTimeout(expiry);
      expiry = setTimeout(release, seconds * 1000);
    };

    /** Peer → phone. Media is dropped rather than queued when TCP falls behind. */
    const onUdp = (data, from) => {
      if (!permitted.has(from.address) || sock.writableLength > MAX_TCP_BACKLOG) return;
      const ch = byPort.get(from.port);
      if (ch) {
        const b = Buffer.alloc(4 + pad4(data.length));
        b.writeUInt16BE(ch, 0);
        b.writeUInt16BE(data.length, 2);
        data.copy(b, 4);
        write(b);
      } else {
        write(encode(DATA_INDICATION, crypto.randomBytes(12), [attr(A.PEER, xorAddress(from.address, from.port)), attr(A.DATA, data)]));
      }
    };

    const toPeer = (data, port) => {
      if (udp && port > 0) udp.send(data, port, RELAY_HOST, () => {});
    };

    const allocate = (msg) => {
      if (udp || allocating) return refuse(msg, 437, 'Allocation Mismatch');
      if (msg.attrs.get(A.TRANSPORT)?.[0] !== 17) return refuse(msg, 442, 'Unsupported Transport Protocol');
      allocating = true;
      const u = dgram.createSocket('udp4');
      u.on('message', onUdp);
      u.once('error', () => {
        const early = allocating;
        release();
        try {
          u.close();
        } catch {}
        if (early) refuse(msg, 508, 'Insufficient Capacity');
      });
      u.bind(0, RELAY_HOST, () => {
        if (!allocating || sock.destroyed) {
          u.close();
          return;
        }
        allocating = false;
        udp = u;
        try {
          u.setRecvBufferSize(1024 * 1024);
          u.setSendBufferSize(1024 * 1024);
        } catch {}
        extend(LIFETIME_S);
        reply(msg, [
          attr(A.RELAYED, xorAddress(RELAY_HOST, u.address().port)),
          attr(A.MAPPED, xorAddress(mappedIp(sock), sock.remotePort || 1)),
          attr(A.LIFETIME, u32(LIFETIME_S)),
        ]);
      });
    };

    const onMessage = (msg) => {
      const method = msg.type & 0x3eef;
      const cls = msg.type & 0x0110;
      if (cls === 0x010) {
        if (method !== M.SEND) return;
        const peer = readXorAddress(msg.attrs.get(A.PEER));
        const data = msg.attrs.get(A.DATA);
        if (peer && data && permitted.has(peer.ip)) toPeer(data, peer.port);
        return;
      }
      if (cls !== 0) return;
      if (method === M.BINDING) {
        write(encode(msg.type | SUCCESS, msg.txid, [attr(A.MAPPED, xorAddress(mappedIp(sock), sock.remotePort || 1))]));
        return;
      }

      // Long-term credentials: first try is always challenged with a nonce.
      if (!msg.attrs.has(A.INTEGRITY)) return challenge(msg, 401, 'Unauthorized');
      if (msg.attrs.get(A.NONCE)?.toString() !== nonce) return challenge(msg, 438, 'Stale Nonce');
      const cred = getCredential();
      const k = cred && keyFor(cred.username, cred.credential);
      if (!k || msg.attrs.get(A.USERNAME)?.toString() !== cred.username || !validMac(msg, k)) return challenge(msg, 401, 'Unauthorized');
      key = k;

      if (method === M.ALLOCATE) return allocate(msg);
      if (!udp) return refuse(msg, 437, 'Allocation Mismatch');

      if (method === M.REFRESH) {
        const want = msg.attrs.get(A.LIFETIME);
        const seconds = want?.length === 4 ? Math.min(want.readUInt32BE(0), LIFETIME_S) : LIFETIME_S;
        if (seconds === 0) release();
        else extend(seconds);
        return reply(msg, [attr(A.LIFETIME, u32(seconds))]);
      }
      if (method === M.PERMIT || method === M.BIND) {
        const peer = readXorAddress(msg.attrs.get(A.PEER));
        if (!peer) return refuse(msg, 400, 'Bad Request');
        if (peer.ip !== RELAY_HOST) return refuse(msg, 403, 'Forbidden');
        if (method === M.BIND) {
          const ch = msg.attrs.get(A.CHANNEL)?.readUInt16BE(0) ?? 0;
          const taken = byChannel.has(ch) && byChannel.get(ch) !== peer.port;
          const other = byPort.has(peer.port) && byPort.get(peer.port) !== ch;
          if (ch < 0x4000 || ch > 0x7fff || taken || other) return refuse(msg, 400, 'Bad Request');
          byChannel.set(ch, peer.port);
          byPort.set(peer.port, ch);
        }
        permitted.add(peer.ip);
        return reply(msg);
      }
      refuse(msg, 400, 'Bad Request');
    };

    sock.on('data', (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let o = 0;
      while (pending.length - o >= 4) {
        const head = pending.readUInt16BE(o);
        const len = pending.readUInt16BE(o + 2);
        const isChannel = head >= 0x4000 && head <= 0x7fff;
        if (!isChannel && head >= 0x4000) return drop();
        const total = isChannel ? 4 + pad4(len) : 20 + len;
        if (total > MAX_FRAME + 24) return drop();
        if (pending.length - o < total) break;
        const frame = pending.subarray(o, o + total);
        o += total;
        if (isChannel) {
          const port = byChannel.get(head);
          if (port) toPeer(frame.subarray(4, 4 + len), port);
        } else {
          if (len % 4 || frame.readUInt32BE(4) !== MAGIC) return drop();
          const msg = decode(frame);
          try {
            if (msg) onMessage(msg);
          } catch {
            return drop(); // malformed attribute
          }
        }
      }
      // Copy the leftover so a tiny tail doesn't pin a large chunk in memory.
      pending = o ? Buffer.from(pending.subarray(o)) : pending;
    });
    sock.on('error', () => {});
    sock.on('close', drop);
  }

  /** Drops every relay, e.g. when the phone's session ends. */
  function reset() {
    for (const s of clients) s.destroy();
  }

  return { handle, reset, count: () => clients.size };
}

function mappedIp(sock) {
  const ip = String(sock.remoteAddress || '').replace(/^::ffff:/, '');
  return /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : RELAY_HOST;
}

module.exports = { createTurnRelay, looksLikeTurn };
