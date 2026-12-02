const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventBus } = require(process.env.RELAY_EVENT_BUS || './event-bus.js');
const { DonationAlerts } = require(process.env.RELAY_DONATION_ALERTS || './donation-alerts.js');
class Socket extends EventTarget {
  sent = []; readyState = 1;
  send(value) { this.sent.push(JSON.parse(value)); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  message(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
test('DonationAlerts handshake, deduplication and reconnect use simulated data', async () => {
  const realSet = global.setTimeout, realClear = global.clearTimeout;
  const timers = new Map(), sockets = [], calls = []; let next = 0;
  global.setTimeout = (fn, ms) => { const id = ++next; timers.set(id, { fn, ms }); return id; };
  global.clearTimeout = id => timers.delete(id);
  const request = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('user/oauth')) return { ok: true, status: 200, json: async () => ({ data: { id: 42, socket_connection_token: 'synthetic-socket-token', email: 'synthetic-private-email' } }) };
    return { ok: true, status: 200, json: async () => ({ channels: [{ channel: '$alerts:donation_42', token: 'synthetic-channel-token' }] }) };
  };
  const bus = new EventBus(), adapter = new DonationAlerts(bus, () => { const socket = new Socket(); sockets.push(socket); return socket; }, request);
  try {
    await adapter.connect('synthetic-oauth-token');
    sockets[0].dispatchEvent(new Event('open'));
    assert.equal(sockets[0].sent[0].id, 1);
    sockets[0].message({ id: 1, result: { client: 'synthetic-client' } });
    await tick();
    assert.equal(sockets[0].sent[1].id, 2);
    sockets[0].message({ id: 2, result: {} });
    assert.equal(adapter.status(), 'connected');
    const event = { result: { type: 0, channel: '$alerts:donation_42', data: { data: { id: 123, username: 'viewer', amount: 100, currency: 'RUB', message: 'hello' } } } };
    sockets[0].message(event); sockets[0].message(event);
    assert.equal(bus.list().length, 1);
    assert.equal(bus.list()[0].kind, 'donation');
    assert(!JSON.stringify(bus.list()).includes('synthetic-oauth-token'));
    assert(!JSON.stringify(bus.list()).includes('synthetic-private-email'));
    sockets[0].close();
    assert.equal(adapter.status(), 'reconnecting');
    const retry = [...timers.entries()].find(([, value]) => value.ms === 3000);
    assert(retry); timers.delete(retry[0]); retry[1].fn(); await tick();
    assert.equal(sockets.length, 2);
    assert.equal(calls.filter(x => x.url.includes('user/oauth')).length, 2);
  } finally { adapter.disconnect(); global.setTimeout = realSet; global.clearTimeout = realClear; }
});
