const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { ObsClient } = require(process.env.RELAY_OBS_CLIENT || './obs-client.js');

class Socket extends EventTarget {
  readyState = 1;
  sent = [];
  send(value) { this.sent.push(JSON.parse(value)); }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  message(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
}

test('OBS authenticates, enforces requests, handles responses and reconnects', async () => {
  const realSet = global.setTimeout;
  const realClear = global.clearTimeout;
  const timers = new Map();
  let nextTimer = 0;
  global.setTimeout = (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; };
  global.clearTimeout = id => timers.delete(id);
  const sockets = [];
  const client = new ObsClient(() => { const socket = new Socket(); sockets.push(socket); return socket; });
  const states = [];
  client.on('status', state => states.push(state));
  try {
    assert.throws(() => client.connect('ws://remote.invalid:4455', 'password'));
    client.connect('ws://127.0.0.1:4455', 'synthetic-password');
    sockets[0].message({ op: 0, d: { authentication: { salt: 'salt', challenge: 'challenge' } } });
    const hash = s => createHash('sha256').update(s).digest('base64');
    assert.equal(sockets[0].sent[0].d.authentication, hash(hash('synthetic-passwordsalt') + 'challenge'));
    assert(!JSON.stringify(sockets[0].sent).includes('synthetic-password'));
    sockets[0].message({ op: 2, d: { negotiatedRpcVersion: 1 } });
    assert.equal(client.status(), 'connected');
    await assert.rejects(client.request('CallVendorRequest', {}), /Недопустимый/);
    await assert.rejects(client.request('SetInputVolume', { inputName: 'mic', inputVolumeMul: -1 }), /Недопустимый/);
    const pending = client.request('GetStats');
    const request = sockets[0].sent.at(-1);
    sockets[0].message({ op: 7, d: { requestId: request.d.requestId, requestStatus: { result: true, code: 100 }, responseData: { cpuUsage: 12 } } });
    assert.deepEqual(await pending, { cpuUsage: 12 });
    const aborted = client.request('GetSceneList');
    sockets[0].close();
    await assert.rejects(aborted, /отключён/);
    assert.equal(client.status(), 'reconnecting');
    const timer = [...timers.entries()].find(([, value]) => value.ms === 3000);
    assert(timer);
    timers.delete(timer[0]); timer[1].fn();
    assert.equal(sockets.length, 2);
    sockets[1].message({ op: 0, d: {} });
    sockets[1].message({ op: 2, d: {} });
    assert.equal(client.status(), 'connected');
    const kicked = new Event('close'); Object.defineProperty(kicked, 'code', { value: 4011 });
    sockets[1].dispatchEvent(kicked);
    assert.equal(client.status(), 'error');
    assert(![...timers.values()].some(value => value.ms === 3000));
    client.disconnect();
    assert.equal(client.status(), 'disconnected');
    assert(states.includes('reconnecting'));
  } finally { client.disconnect(); global.setTimeout = realSet; global.clearTimeout = realClear; }
});
