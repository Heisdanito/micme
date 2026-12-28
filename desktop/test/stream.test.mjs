import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createVideoWatchdog, orderCodecs } from '../src/lib/watchdog.js';

// ---- audio worklet, run against a simulated clock ----
const source = fs.readFileSync(new URL('../src/lib/pcm-worklet.js', import.meta.url), 'utf8');
function loadPlayer() {
  const clock = { t: 0 };
  let Player;
  class Base { port = { postMessage() {}, onmessage: null }; }
  const scope = { get currentTime() { return clock.t; } };
  // `with` lets the worklet read currentTime as a live global.
  new Function('AudioWorkletProcessor', 'registerProcessor', 'scope', `with (scope) { ${source} }`)(Base, (_n, c) => (Player = c), scope);
  return { player: new Player(), clock };
}

/** Sends 20 ms sine frames at `arrive(i)` ms and returns the rendered audio. */
function simulate({ seconds, arrive, phoneRate = 48000 }) {
  const { player, clock } = loadPlayer();
  const out = [];
  const fills = [];
  let frame = 0;
  let phase = 0;
  for (let n = 0; n < (seconds * 48000) / 128; n++) {
    clock.t = (n * 128) / 48000;
    while (arrive(frame) <= clock.t * 1000 * (phoneRate / 48000)) {
      const f = new Float32Array(960);
      for (let i = 0; i < 960; i++) f[i] = 0.5 * Math.sin((phase++ * 2 * Math.PI * 440) / 48000);
      player.port.onmessage({ data: f });
      frame++;
    }
    const block = new Float32Array(128);
    player.process([], [[block]]);
    out.push(...block);
    fills.push((player.write - player.read) / 48);
  }
  let maxStep = 0;
  for (let i = 1; i < out.length; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
  return { player, out, fills, maxStep };
}
const SINE_STEP = 0.5 * 2 * Math.PI * (440 / 48000); // steepest step of the input itself

test('audio: a steady link plays without dropouts at a low delay', () => {
  const r = simulate({ seconds: 10, arrive: (i) => i * 20 });
  assert.equal(r.player.underruns, 0);
  assert.ok(Math.max(...r.fills) < 110, `max fill ${Math.max(...r.fills)}`);
  assert.ok(r.maxStep < SINE_STEP * 1.2, `step ${r.maxStep}`);
});

test('audio: clock drift in either direction never causes a dropout or a click', () => {
  for (const phoneRate of [48000 * 1.001, 48000 * 0.999]) {
    const r = simulate({ seconds: 90, arrive: (i) => i * 20, phoneRate });
    assert.equal(r.player.underruns, 0, `rate ${phoneRate}`);
    assert.ok(Math.max(...r.fills) < 130);
    assert.ok(r.maxStep < SINE_STEP * 1.2, `step ${r.maxStep}`);
  }
});

test('audio: repeated 90 ms stalls grow the buffer until they stop being heard', () => {
  const r = simulate({ seconds: 14, arrive: (i) => (i % 25 < 5 ? (Math.floor(i / 25) * 25 + 5) * 20 : i * 20) });
  assert.ok(r.player.underruns <= 4, `underruns ${r.player.underruns}`);
  assert.ok(r.player.target > 60 * 48);
  assert.ok(r.maxStep < 0.06, `step ${r.maxStep}`);
});

test('audio: a burst after a long stall is skipped, so delay does not pile up', () => {
  const r = simulate({ seconds: 6, arrive: (i) => (i >= 100 && i < 125 ? 2500 : i * 20) });
  assert.ok(r.fills.at(-1) < 150, `fill ${r.fills.at(-1)}`);
  assert.ok(r.maxStep < 0.06, `step ${r.maxStep}`);
});

// ---- video watchdog ----
const run = (steps) => {
  const w = createVideoWatchdog();
  const fired = [];
  steps.forEach((s, i) => {
    const v = w.check({ expected: true, live: true, now: i * 1000, ...s });
    if (v) fired.push([i, v]);
  });
  return fired;
};

test('watchdog: stays quiet while frames flow, or when no video is expected', () => {
  assert.deepEqual(run(Array.from({ length: 60 }, (_, i) => ({ framesDecoded: i * 30, framesReceived: i * 30 }))), []);
  assert.deepEqual(run(Array.from({ length: 60 }, () => ({ expected: false }))), []);
});

test('watchdog: restarts a frozen camera, then backs off', () => {
  const at = run(Array.from({ length: 40 }, () => ({ framesDecoded: 100, framesReceived: 100 }))).map(([i]) => i);
  assert.deepEqual(at.slice(0, 3), [4, 12, 28]);
});

test('watchdog: a still phone screen is not a stall', () => {
  assert.deepEqual(run(Array.from({ length: 60 }, () => ({ screen: true, framesDecoded: 3, framesReceived: 3 }))), []);
});

test('watchdog: undecodable video asks to avoid H.264; a stuck setup does not', () => {
  assert.equal(run(Array.from({ length: 6 }, (_, i) => ({ framesReceived: i * 30 })))[0][1].avoidH264, true);
  assert.equal(run(Array.from({ length: 12 }, () => ({ live: false })))[0][1].avoidH264, false);
});

test('codec order prefers H.264 and keeps the rest in place', () => {
  const list = ['video/VP8', 'video/rtx', 'video/VP9', 'video/H264'].map((mimeType) => ({ mimeType }));
  assert.deepEqual(orderCodecs(list).map((c) => c.mimeType), ['video/H264', 'video/VP8', 'video/rtx', 'video/VP9']);
  assert.equal(orderCodecs(list, { avoidH264: true })[0].mimeType, 'video/VP8');
});
