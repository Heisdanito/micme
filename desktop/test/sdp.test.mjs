import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boostVideoStart, tuneOpus } from '../src/lib/sdp.js';

test('tuneOpus merges voice params into the existing fmtp line', () => {
  const sdp = 'a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=0\r\n';
  const out = tuneOpus(sdp);
  assert.match(out, /a=fmtp:111 minptime=10;useinbandfec=1;maxaveragebitrate=128000;stereo=0;usedtx=0/);
});

test('tuneOpus adds an fmtp line when missing', () => {
  const out = tuneOpus('a=rtpmap:109 opus/48000/2\r\n');
  assert.match(out, /a=rtpmap:109 opus\/48000\/2\r\na=fmtp:109 maxaveragebitrate=128000/);
});

test('boostVideoStart tags every video codec and leaves the rest alone', () => {
  const out = boostVideoStart('a=rtpmap:96 VP8/90000\r\na=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=96\r\na=rtpmap:102 H264/90000\r\na=fmtp:102 packetization-mode=1\r\n');
  assert.equal(
    out,
    'a=rtpmap:96 VP8/90000\r\na=fmtp:96 x-google-start-bitrate=2000\r\na=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=96\r\na=rtpmap:102 H264/90000\r\na=fmtp:102 packetization-mode=1;x-google-start-bitrate=2000\r\n',
  );
});
