const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventBus } = require(process.env.RELAY_EVENT_BUS || './event-bus.js');
const { TwitchChat } = require(process.env.RELAY_TWITCH_CHAT || './twitch-chat.js');

class Socket extends EventTarget {
  readyState = 1;
  close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  message(packet) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(packet) })); }
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('Twitch subscription, event deduplication, handoff, reply and moderation use simulated responses', async () => {
  const sockets = [];
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('oauth2/validate')) return { ok: true, status: 200, json: async () => ({ client_id: 'client123456', user_id: '123', scopes: ['user:read:chat'] }) };
    if (url.includes('chat/messages')) return { ok: true, status: 200, json: async () => ({ data: [{ is_sent: true }] }) };
    if (url.includes('moderation/chat')) return { ok: true, status: 204 };
    if (url.includes('moderation/bans')) return { ok: true, status: 200, json: async () => ({ data: [{ user_id: '789', broadcaster_id: '456' }] }) };
    return { ok: true, status: 202, json: async () => ({ data: [] }) };
  };
  const bus = new EventBus();
  const chat = new TwitchChat(bus, () => { const socket = new Socket(); sockets.push(socket); return socket; }, request);
  try {
    await chat.connect({ clientId: 'client123456', token: 'synthetic-token', broadcasterId: '456' });
    sockets[0].message({ metadata: { message_type: 'session_welcome' }, payload: { session: { id: 'session', keepalive_timeout_seconds: 20 } } });
    await tick();
    assert.equal(chat.status(), 'connected');
    const subscription = JSON.parse(calls.find(x => x.url.includes('eventsub/subscriptions')).options.body);
    assert.equal(subscription.condition.user_id, '123');
    assert.equal(subscription.condition.broadcaster_user_id, '456');
    const notification = { metadata: { message_type: 'notification', subscription_type: 'channel.chat.message', message_timestamp: '2026-01-01T00:00:00Z' }, payload: { event: { message_id: 'm1', chatter_user_id: '789', chatter_user_name: 'viewer', badges: [{ set_id: 'vip' }], message: { text: 'hello', fragments: [] } } } };
    sockets[0].message(notification); sockets[0].message(notification);
    assert.equal(bus.list().length, 1);
    assert(!JSON.stringify(bus.list()).includes('synthetic-token'));
    sockets[0].message({ metadata: { message_type: 'session_reconnect' }, payload: { session: { reconnect_url: 'wss://eventsub.wss.twitch.tv/reconnect?ticket=synthetic' } } });
    assert.equal(sockets.length, 2);
    assert.equal(sockets[0].readyState, 1);
    sockets[1].message({ metadata: { message_type: 'session_welcome' }, payload: { session: { id: 'handoff', keepalive_timeout_seconds: 20 } } });
    assert.equal(sockets[0].readyState, 3);
    assert.equal(chat.status(), 'connected');
    sockets[1].message(notification);
    assert.equal(bus.list().length, 1);
    assert.equal(await chat.send('reply', 'm1'), true);
    assert.equal(JSON.parse(calls.find(x => x.url.includes('chat/messages')).options.body).reply_parent_message_id, 'm1');
    assert.equal(await chat.moderate('delete', 'm1', '789'), true);
    assert(calls.find(x => x.url.includes('moderation/chat?')).url.includes('message_id=m1'));
    assert.equal(await chat.moderate('timeout', 'm1', '789', 60), true);
    assert.equal(JSON.parse(calls.find(x => x.url.includes('moderation/bans?')).options.body).data.duration, 60);
    await assert.rejects(chat.moderate('delete', '', '789'));
  } finally { chat.disconnect(); }
});
