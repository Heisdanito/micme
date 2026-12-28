const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { createSignalingServer } = require('../electron/server.cjs');
const { createRecordings } = require('../electron/recordings.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'micme-turn-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function pair() {
  const srv = createSignalingServer({ getCode: () => 'ABC234', adminSecret: 's', name: 'pc', downloadsDir: dir, getHosts: () => ['10.0.0.2'] });
  const port = await srv.listen(18900, 50);
  const connect = (hello) =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const inbox = [];
      const waiters = [];
      ws.on('message', (d) => {
        const m = JSON.parse(d);
        if (waiters.length) waiters.shift()(m);
        else inbox.push(m);
      });
      ws.next = () => new Promise((r) => (inbox.length ? r(inbox.shift()) : waiters.push(r)));
      ws.say = (m) => ws.send(JSON.stringify(m));
      ws.on('open', () => (ws.say(hello), resolve(ws)));
    });
  const desk = await connect({ t: 'hello', role: 'desktop', code: 's' });
  await desk.next();
  const joinPhone = () => connect({ t: 'hello', role: 'phone', code: 'ABC234' });
  return { srv, port, desk, joinPhone };
}

test('welcome carries relay credentials, addresses and heartbeat support', async () => {
  const { srv, joinPhone } = await pair();
  const phone = await joinPhone();
  const w = await phone.next();
  assert.equal(w.turn.credential, w.token);
  assert.deepEqual(w.hosts, ['10.0.0.2']);
  assert.equal(w.heartbeat, true);
  phone.say({ t: 'ping' });
  assert.deepEqual(await phone.next(), { t: 'pong' });
  await srv.close();
});

test('phone-left says whether the phone was lost, left or was disconnected', async () => {
  const { srv, desk, joinPhone } = await pair();
  for (const [leave, reason] of [
    [(p) => p.terminate(), 'lost'],
    [(p) => (p.say({ t: 'bye' }), p.close()), 'bye'],
    [() => desk.say({ t: 'kick' }), 'kicked'],
  ]) {
    const phone = await joinPhone();
    await phone.next();
    assert.equal((await desk.next()).t, 'phone-joined');
    leave(phone);
    let m;
    do m = await desk.next();
    while (m.t === 'bye');
    assert.deepEqual(m, { t: 'phone-left', reason });
  }
  await srv.close();
});

const allocate = (extra = Buffer.alloc(0)) => {
  const head = Buffer.alloc(20);
  const transport = Buffer.from([0, 0x19, 0, 4, 17, 0, 0, 0]);
  head.writeUInt16BE(0x0003, 0);
  head.writeUInt16BE(transport.length + extra.length, 2);
  head.writeUInt32BE(0x2112a442, 4);
  return Buffer.concat([head, transport, extra]);
};
const exchange = (port, data) =>
  new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(data));
    s.once('data', (d) => (resolve(d), s.destroy()));
    s.once('close', () => resolve(null));
    s.on('error', () => {});
  });

test('relay refuses strangers and survives garbage on the port', async () => {
  const { srv, port } = await pair();
  const r = await exchange(port, allocate());
  assert.equal(r.readUInt16BE(0), 0x0113); // allocate error
  assert.ok(r.includes('Unauthorized'));
  assert.equal(await exchange(port, Buffer.from([0, 3, 0, 9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 1, 2, 3, 4, 5, 6, 7])), null);
  assert.equal(await exchange(port, Buffer.alloc(400, 0x01)), null);
  // Invalid request targets must not crash the app.
  assert.match((await exchange(port, 'GET // HTTP/1.1\r\nHost: x\r\n\r\n')).toString(), /^HTTP\/1.1 400/);
  assert.equal(await exchange(port, 'GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'), null);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
  await srv.close();
});

test('a large upload survives the shared port', async () => {
  const { srv, port, joinPhone } = await pair();
  const phone = await joinPhone();
  const { token } = await phone.next();
  const body = Buffer.alloc(20 * 1024 * 1024, 5);
  const res = await fetch(`http://127.0.0.1:${port}/api/upload?name=big.bin&size=${body.length}`, { method: 'POST', body, headers: { 'x-micme-token': token } });
  assert.equal(res.status, 200);
  assert.ok(fs.readFileSync(path.join(dir, 'big.bin')).equals(body));
  await srv.close();
});

test('recordings are written in order and empty ones are removed', async () => {
  const rec = createRecordings(() => path.join(dir, 'rec'));
  const a = await rec.start();
  const b = await rec.start();
  await Promise.all([rec.append(a, Buffer.from('one')), rec.append(a, Buffer.from('two'))]);
  const file = await rec.stop(a);
  assert.equal(fs.readFileSync(file, 'utf8'), 'onetwo');
  assert.equal(await rec.stop(b), null);
  assert.equal(fs.readdirSync(path.join(dir, 'rec')).length, 1);
  await assert.rejects(rec.append(a, Buffer.from('x')));
});
